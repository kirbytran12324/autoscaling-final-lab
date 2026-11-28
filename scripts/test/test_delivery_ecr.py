"""Offline checks for archive image promotion and the AWS overlay handoff."""
import copy
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import yaml


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import aws_ecr_release as ecr
from release_record import IMAGE_NAMES, REPOSITORY


COMMIT = "a" * 40
ACCOUNT = "123456789012"
DIGEST = "sha256:" + "b" * 64
ARGS = COMMIT, "123", "2", ACCOUNT
RELEASE = {
    "schemaVersion": 1, "commit": COMMIT,
    "workflowRun": f"https://github.com/{REPOSITORY}/actions/runs/123", "workflowAttempt": "2",
    "images": {name: f"ghcr.io/kirbytran12324/metronome-{name}@{DIGEST}" for name in sorted(IMAGE_NAMES)},
}
SETTINGS = (ROOT / "k8s/aws/archive/deployment.env.example").read_text(encoding="utf-8")


class EcrDeliveryTests(unittest.TestCase):
    def test_receipt_rejects_mismatched_digest_or_account(self):
        receipt = ecr.delivery_record(RELEASE, *ARGS)
        for mode in ("digest", "account", "extra", "missing"):
            with self.subTest(mode=mode):
                candidate = copy.deepcopy(receipt)
                if mode == "digest":
                    candidate["images"]["simulator"] = candidate["images"]["simulator"][:-1] + "c"
                elif mode == "account":
                    candidate["registry"] = candidate["registry"].replace(ACCOUNT, "999999999999")
                elif mode == "extra":
                    candidate["images"]["control-api"] = candidate["images"]["simulator"]
                else:
                    del candidate["images"]["explorer-web"]
                with self.assertRaisesRegex(ValueError, "match the verified"):
                    ecr.deployment_env(candidate, SETTINGS, *ARGS)

    def test_release_and_workload_settings_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "does not match"):
            ecr.delivery_record(RELEASE, COMMIT, "123", "3", ACCOUNT)
        receipt = ecr.delivery_record(RELEASE, *ARGS)
        for settings in (SETTINGS.replace(ACCOUNT, "999999999999"), SETTINGS + "AWS_PROFILE=wrong\n",
                         SETTINGS + "DYNAMODB_TABLE_NAME=other\n",
                         SETTINGS.replace("subnet-0123456789abcdef1", "subnet-0123456789abcdef0")):
            with self.assertRaises(ValueError):
                ecr.deployment_env(receipt, settings, *ARGS)

    def test_copy_preserves_digest_and_identical_retry_skips_all_writes(self):
        receipt = ecr.delivery_record(RELEASE, *ARGS)
        with patch.object(ecr, "tag_digest", side_effect=[None, DIGEST, None, DIGEST, DIGEST]), \
             patch.object(ecr.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0),
                                                             subprocess.CompletedProcess([], 1)]) as command:
            ecr.publish(receipt, ACCOUNT)
            self.assertEqual(command.call_count, 2)
            for name, call in zip(("simulator", "explorer-web"), command.call_args_list):
                destination = receipt["images"][name].split("@")[0]
                self.assertEqual(call.args[0], ["skopeo", "copy", "--all", "--preserve-digests",
                                                f"docker://{RELEASE['images'][name]}", f"docker://{destination}:{COMMIT}"])
        with patch.object(ecr, "tag_digest", return_value=DIGEST), patch.object(ecr.subprocess, "run") as command:
            ecr.publish(receipt, ACCOUNT)
            command.assert_not_called()

    def test_conflict_is_checked_before_copy_and_post_copy_mismatch_stops(self):
        receipt = ecr.delivery_record(RELEASE, *ARGS)
        wrong = "sha256:" + "c" * 64
        with patch.object(ecr, "tag_digest", side_effect=[None, wrong]), patch.object(ecr.subprocess, "run") as command:
            with self.assertRaisesRegex(ValueError, "different digest"):
                ecr.publish(receipt, ACCOUNT)
            command.assert_not_called()
        with patch.object(ecr, "tag_digest", side_effect=[None, None, None, wrong]), \
             patch.object(ecr.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as command:
            with self.assertRaisesRegex(ValueError, "did not confirm"):
                ecr.publish(receipt, ACCOUNT)
            command.assert_called_once()

    def test_missing_tag_is_distinct_from_aws_error(self):
        with patch.object(ecr.subprocess, "run", return_value=subprocess.CompletedProcess([], 254, "", "(ImageNotFoundException)")):
            self.assertIsNone(ecr.tag_digest(ACCOUNT, "simulator", COMMIT))
        with patch.object(ecr.subprocess, "run", return_value=subprocess.CompletedProcess([], 254, "", "(AccessDeniedException)")):
            with self.assertRaisesRegex(ValueError, "Could not check"):
                ecr.tag_digest(ACCOUNT, "simulator", COMMIT)

    def test_workflow_requires_manual_main_release_and_environment(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/publish-ecr.yaml").read_text(encoding="utf-8"))
        self.assertEqual(set(workflow[True]), {"workflow_dispatch"})
        job = workflow["jobs"]["publish"]
        self.assertEqual(job["environment"], "ecr-publish")
        self.assertEqual(job["permissions"]["id-token"], "write")
        for gate in ("ECR_PUBLISH_ENABLED", "refs/heads/main", REPOSITORY):
            self.assertIn(gate, job["if"])
        self.assertNotIn("kubectl", json.dumps(job))

    @unittest.skipUnless(shutil.which("kubectl"), "kubectl required for Kustomize render")
    def test_manifest_validator_uses_archive_fixture_with_or_without_local_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tree = root / "k8s"
            for folder in ("base", "explorer", "aws/archive"):
                shutil.copytree(ROOT / "k8s" / folder, tree / folder,
                                ignore=shutil.ignore_patterns("deployment.env"))
            scripts = root / "scripts"
            scripts.mkdir()
            for script in ("validate-manifests.py", "schema_validation.py"):
                shutil.copyfile(ROOT / "scripts" / script, scripts / script)

            command = [sys.executable, str(scripts / "validate-manifests.py")]
            settings = tree / "aws/archive/deployment.env"
            clean = subprocess.run(command, check=True, text=True, capture_output=True)
            self.assertIn(f"OK {Path('k8s/aws/archive')}", clean.stdout)
            self.assertFalse(settings.exists())

            invalid = b"SIMULATOR_IMAGE=invalid-local-image\n"
            settings.write_bytes(invalid)
            configured = subprocess.run(command, check=True, text=True, capture_output=True)
            self.assertEqual(configured.stdout, clean.stdout)
            self.assertEqual(settings.read_bytes(), invalid)

    @unittest.skipUnless(shutil.which("kubectl"), "kubectl required for Kustomize render")
    def test_receipt_renders_only_archive_workloads_at_verified_digests(self):
        receipt = ecr.delivery_record(RELEASE, *ARGS)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tree = root / "k8s"
            for folder in ("base", "explorer", "aws/archive"):
                shutil.copytree(ROOT / "k8s" / folder, tree / folder, ignore=shutil.ignore_patterns("deployment.env"))
            record = root / "ecr-release.json"
            settings = root / "archive-settings.env"
            record.write_text(json.dumps(receipt), encoding="utf-8")
            hostname = "archive.example.net"
            settings_lines = [line for line in SETTINGS.splitlines() if not line.startswith("APP_HOSTNAME=")]
            settings.write_text("\n".join([*settings_lines, f"APP_HOSTNAME={hostname}", ""]), encoding="utf-8")
            command = [sys.executable, str(ROOT / "scripts/aws_ecr_release.py"), "overlay", str(record),
                       "--commit", COMMIT, "--run", "123", "--attempt", "2", "--account", ACCOUNT,
                       "--settings", str(settings), "--output", str(tree / "aws/archive/deployment.env")]
            subprocess.run(command, check=True, text=True, capture_output=True)
            duplicate = subprocess.run(command, text=True, capture_output=True)
            self.assertNotEqual(duplicate.returncode, 0)
            self.assertIn("new output file", duplicate.stderr)
            rendered = subprocess.run(["kubectl", "kustomize", str(tree / "aws/archive")], check=True, text=True, capture_output=True)
        resources = list(yaml.safe_load_all(rendered.stdout))
        self.assertFalse({"Job", "CronJob", "PersistentVolumeClaim"} & {resource["kind"] for resource in resources})
        ingress, = [resource for resource in resources if resource["kind"] == "Ingress"]
        self.assertEqual([rule["host"] for rule in ingress["spec"]["rules"]], [hostname])
        images = {pod["image"] for resource in resources if resource["kind"] == "Deployment"
                  for pod in resource["spec"]["template"]["spec"]["containers"]}
        self.assertEqual(images, set(receipt["images"].values()))
