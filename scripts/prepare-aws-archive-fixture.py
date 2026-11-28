"""Render a suspended, one-shot AWS sample archive import from committed fixture bytes."""
import argparse
import base64
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from release_record import unique_keys


ROOT = Path(__file__).resolve().parents[1]
RUN_ID = "sample-32-002"
REGION = "ap-southeast-1"
NAMESPACE = "autoscaling-lab"
JOB_NAME = f"metronome-import-{RUN_ID}"
FIXTURE_PATH = f"evidence/tournaments/runs/{RUN_ID}"


def committed_fixture(commit):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Supply an exact 40-character release commit SHA")
    result = subprocess.run(["git", "ls-tree", "-r", "-z", commit, "--", FIXTURE_PATH],
                            cwd=ROOT, check=True, capture_output=True, timeout=30)
    files = {}
    for entry in result.stdout.decode("ascii").split("\0"):
        if not entry:
            continue
        metadata, path = entry.split("\t", 1)
        mode, kind, blob = metadata.split()
        name = path.removeprefix(f"{FIXTURE_PATH}/")
        if (mode != "100644" or kind != "blob" or not re.fullmatch(r"[A-Za-z0-9_.-]+", name)
                or name in files or name in (".", "..")):
            raise ValueError("The fixture must contain unique regular files in one directory")
        # Read the stored blob directly so attributes and core.autocrlf cannot change any bytes.
        files[name] = subprocess.run(["git", "cat-file", "blob", blob], cwd=ROOT,
                                     check=True, capture_output=True, timeout=10).stdout
    return files


def verify_fixture(files):
    manifest = files.get("SHA256SUMS", b"").decode("ascii")
    entries = []
    for line in manifest.splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([A-Za-z0-9_.-]+)", line)
        if not match:
            raise ValueError("Invalid fixture checksum entry")
        digest, name = match.groups()
        entries.append((name, digest))
    checksums = unique_keys(entries)
    if set(checksums) != set(files) - {"SHA256SUMS"} or "report.html" not in checksums:
        raise ValueError("Fixture checksum manifest does not cover the archived files")
    if any(sha256(files[name]).hexdigest() != digest for name, digest in checksums.items()):
        raise ValueError("Fixture files do not match the committed checksums")
    return checksums["report.html"]


def render(commit, settings, account, publisher):
    if not re.fullmatch(r"[0-9]{12}", account):
        raise ValueError("Supply the intended 12-digit AWS account ID")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", publisher):
        raise ValueError("Supply the publisher ServiceAccount from the lab output")
    values = unique_keys(line.split("=", 1) for line in settings.splitlines()
                         if line.strip() and not line.lstrip().startswith("#"))
    image = values.get("SIMULATOR_IMAGE", "")
    registry = rf"{account}\.dkr\.ecr\.{REGION}\.amazonaws\.com"
    if not re.fullmatch(rf"{registry}/metronome-simulator@sha256:[0-9a-f]{{64}}", image):
        raise ValueError("SIMULATOR_IMAGE must be an ECR digest in the intended account and Region")
    table = values.get("DYNAMODB_TABLE_NAME", "")
    bucket = values.get("TOURNAMENT_REPORT_BUCKET", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{3,255}", table) or bucket != f"metronome-lab-reports-{account}-{REGION}":
        raise ValueError("Supply the intended DynamoDB table and retained report bucket from the archive handoff")

    files = committed_fixture(commit)
    report_hash = verify_fixture(files)
    binary_data = {name: base64.b64encode(content).decode("ascii") for name, content in sorted(files.items())}
    if sum(len(name) + len(value) for name, value in binary_data.items()) > 1024 * 1024:
        raise ValueError("The fixture exceeds the ConfigMap size limit")

    metadata = {"name": JOB_NAME, "namespace": NAMESPACE}
    fixture = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": metadata,
               "immutable": True, "binaryData": binary_data}
    service_account = {"apiVersion": "v1", "kind": "ServiceAccount",
                       "metadata": {"name": publisher, "namespace": NAMESPACE},
                       "automountServiceAccountToken": False}
    container = {
        "name": "import", "image": image, "command": ["node"],
        "args": ["src/import-aws-fixture-cli.js", "--fixture-dir", "/fixture", "--account", account,
                 "--region", REGION, "--table", table, "--report-bucket", bucket],
        "env": [{"name": "AWS_EC2_METADATA_DISABLED", "value": "true"}],
        "securityContext": {"allowPrivilegeEscalation": False, "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]}},
        "resources": {"requests": {"cpu": "100m", "memory": "128Mi"},
                      "limits": {"cpu": "500m", "memory": "512Mi"}},
        "volumeMounts": [{"name": "fixture", "mountPath": "/fixture", "readOnly": True},
                         {"name": "tmp", "mountPath": "/tmp"}],
    }
    pod = {
        "serviceAccountName": publisher,
        "automountServiceAccountToken": False,
        "restartPolicy": "Never",
        "securityContext": {"runAsNonRoot": True, "runAsUser": 1000, "runAsGroup": 1000, "fsGroup": 1000,
                            "seccompProfile": {"type": "RuntimeDefault"}},
        "containers": [container],
        "volumes": [{"name": "fixture", "configMap": {"name": JOB_NAME}},
                    {"name": "tmp", "emptyDir": {"sizeLimit": "32Mi"}}],
    }
    job = {"apiVersion": "batch/v1", "kind": "Job", "metadata": metadata,
           "spec": {"suspend": True, "backoffLimit": 0, "activeDeadlineSeconds": 600,
                    "template": {"spec": pod}}}
    return {"apiVersion": "v1", "kind": "List", "items": [service_account, fixture, job]}, report_hash


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--settings", type=Path, required=True, help="Reviewed AWS archive deployment.env")
    parser.add_argument("--account", required=True)
    parser.add_argument("--publisher-service-account", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        resources, report_hash = render(args.commit, args.settings.read_text(encoding="utf-8-sig"), args.account,
                                        args.publisher_service_account)
        with args.output.open("x", encoding="utf-8", newline="\n") as output:
            json.dump(resources, output, indent=2)
            output.write("\n")
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f"AWS fixture preparation failed: {error}\n")
    print(f"Prepared suspended import for {RUN_ID}. Report SHA-256 {report_hash}")


if __name__ == "__main__":
    main()
