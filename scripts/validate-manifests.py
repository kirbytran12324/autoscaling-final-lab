"""Render Kustomizations, verify workload boundaries and optionally validate schemas."""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

import yaml

from schema_validation import validate_schemas

ROOT = Path(__file__).resolve().parents[1]


def render(directory):
    output = subprocess.run(
        ["kubectl", "kustomize", str(directory)], check=True,
        capture_output=True, text=True, encoding="utf-8",
    ).stdout
    objects = [obj for obj in yaml.safe_load_all(output) if obj]
    identities = [(obj["apiVersion"], obj["kind"],
                   obj["metadata"].get("namespace"), obj["metadata"]["name"])
                  for obj in objects]
    assert len(identities) == len(set(identities)), f"duplicate resources in {directory}"
    return objects


def render_aws_archive(k8s):
    with TemporaryDirectory(prefix="aws-archive-render-") as temporary:
        tree = Path(temporary) / "k8s"
        for relative in ("base", "explorer", "aws/archive"):
            shutil.copytree(k8s / relative, tree / relative,
                            ignore=shutil.ignore_patterns("deployment.env"))
        archive = tree / "aws/archive"
        shutil.copyfile(archive / "deployment.env.example", archive / "deployment.env")
        return render(archive)


def validate_aws_archive(objects):
    kinds = {obj["kind"] for obj in objects}
    assert kinds.isdisjoint({"Job", "CronJob", "PersistentVolume", "PersistentVolumeClaim"}), (
        "the AWS archive overlay must not start tournaments or manage persistent volumes")

    deployments = {obj["metadata"]["name"]: obj for obj in objects if obj["kind"] == "Deployment"}
    containers = {"metronome-simulator": "simulator", "metronome-explorer-api": "api",
                  "metronome-explorer-web": "web"}
    assert deployments.keys() == containers.keys(), "unexpected AWS archive workloads"
    registry = r"[0-9]{12}\.dkr\.ecr\.ap-southeast-1\.amazonaws\.com"
    for name, container_name in containers.items():
        pod = deployments[name]["spec"]["template"]["spec"]
        image, = [container["image"] for container in pod["containers"] if container["name"] == container_name]
        assert re.fullmatch(rf"{registry}/{name}@sha256:[0-9a-f]{{64}}", image), (
            f"{name} must use a digest-pinned ECR image")

    for obj in objects:
        if obj["kind"] == "Service":
            assert obj["spec"].get("type", "ClusterIP") == "ClusterIP", "AWS archive services must be private"
    namespace, = [obj for obj in objects if obj["kind"] == "Namespace"]
    assert namespace["metadata"]["labels"]["elbv2.k8s.aws/pod-readiness-gate-inject"] == "enabled"
    ingress, = [obj for obj in objects if obj["kind"] == "Ingress"]
    annotations = ingress["metadata"]["annotations"]
    assert ingress["spec"]["ingressClassName"] == "alb"
    assert annotations["alb.ingress.kubernetes.io/scheme"] == "internal"
    assert json.loads(annotations["alb.ingress.kubernetes.io/listen-ports"]) == [{"HTTPS": 443}]


def validate_azure(directory, objects):
    for obj in objects:
        if obj["kind"] != "Namespace":
            assert obj["metadata"].get("namespace") == "metronome-azure"
        pod = obj.get("spec", {}) if obj["kind"] == "Pod" else (
            obj.get("spec", {}).get("template", {}).get("spec"))
        if pod and "containers" in pod:
            assert pod.get("automountServiceAccountToken") is False
            for container in pod["containers"]:
                assert container["image"].startswith("metronomelab.azurecr.io/")
                security = container["securityContext"]
                assert security["readOnlyRootFilesystem"] is True
                assert security["allowPrivilegeEscalation"] is False
                assert "ALL" in security["capabilities"]["drop"]
        if obj["kind"] == "Service":
            assert obj["spec"].get("type", "ClusterIP") == "ClusterIP"

    by_name = {(obj["kind"], obj["metadata"]["name"]): obj for obj in objects}
    if directory.name == "app":
        simulator = by_name[("Deployment", "metronome-simulator")]
        assert "replicas" not in simulator["spec"], "GitOps must not reset HPA replicas"
        hpa = by_name[("HorizontalPodAutoscaler", "metronome-simulator")]
        assert hpa["spec"]["scaleTargetRef"]["name"] == "metronome-simulator"
        assert not any(obj["kind"] == "Job" for obj in objects), "runner must be opt-in"
        archive = by_name[("PersistentVolumeClaim", "tournament-archive")]
        assert archive["spec"]["accessModes"] == ["ReadWriteMany"]
        api = by_name[("Deployment", "metronome-explorer-api")]
        pod = api["spec"]["template"]["spec"]
        env = {item["name"]: item["value"] for item in pod["containers"][0]["env"]}
        assert env["SIMULATOR_BASE_URL"] == "http://metronome-simulator"
        assert pod["containers"][0]["volumeMounts"][0]["readOnly"] is True
        assert pod["volumes"][0]["persistentVolumeClaim"]["readOnly"] is True
    if directory.name == "runner":
        job = by_name[("Job", "tournament-runner")]
        assert job["spec"]["parallelism"] == job["spec"]["completions"] == 1
        assert job["spec"]["podReplacementPolicy"] == "Failed"
        container = job["spec"]["template"]["spec"]["containers"][0]
        env = {item["name"]: item["value"] for item in container["env"]}
        assert env["SIMULATOR_IMAGE"] == container["image"], "image provenance mismatch"
        assert env["TOURNAMENT_RUN_ID"] == "azure-sample-001"
        state = by_name[("PersistentVolumeClaim", "tournament-state")]
        assert state["spec"]["accessModes"] == ["ReadWriteOncePod"]
    if directory.name == "load-test":
        container = by_name[("Deployment", "metronome-load-test")]["spec"]["template"]["spec"]["containers"][0]
        env = {item["name"]: item["value"] for item in container["env"]}
        assert env["LOCUST_HOST"] == "http://metronome-simulator"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema", action="store_true", help="Require the pinned strict validator and core schemas")
    args = parser.parse_args()
    count = 0
    all_objects = []
    k8s = ROOT / "k8s"
    for source in sorted(k8s.rglob("kustomization.yaml")):
        directory = source.parent
        if directory == k8s / "aws/archive":
            objects = render_aws_archive(k8s)
            validate_aws_archive(objects)
        else:
            objects = render(directory)
        if directory.is_relative_to(k8s / "azure"):
            validate_azure(directory, objects)
        all_objects.extend(objects)
        count += 1
        print(f"OK {directory.relative_to(ROOT)} ({len(objects)} resources)")
    if args.schema:
        validate_schemas(all_objects)
    print(f"Validated {count} Kustomizations; cluster API validation is still required before deployment.")


if __name__ == "__main__":
    main()
