import base64
from hashlib import sha256
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location("fixture", ROOT / "scripts" / "prepare-aws-archive-fixture.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


class ArchiveFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        cls.settings = (ROOT / "k8s" / "aws" / "archive" / "deployment.env.example").read_text()

    def test_render_uses_committed_bytes_and_requires_deliberate_start(self):
        rendered, report_hash = fixture.render(self.commit, self.settings, "123456789012", "metronome-publisher")
        self.assertEqual([obj["kind"] for obj in rendered["items"]], ["ServiceAccount", "ConfigMap", "Job"])
        account, config, job = rendered["items"]
        self.assertTrue(config["immutable"])
        self.assertFalse(account["automountServiceAccountToken"])
        report = base64.b64decode(config["binaryData"]["report.html"])
        self.assertEqual(sha256(report).hexdigest(), report_hash)
        self.assertEqual(report_hash, "0e7b96ebf8b0e10e089b10e4ad6fa9399887010c9d006d44ffe822b193a43652")
        self.assertTrue(job["spec"]["suspend"])
        self.assertEqual(job["spec"]["backoffLimit"], 0)
        pod = job["spec"]["template"]["spec"]
        self.assertEqual(pod["serviceAccountName"], account["metadata"]["name"])
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(pod["volumes"][0]["configMap"]["name"], config["metadata"]["name"])
        self.assertIn("src/import-aws-fixture-cli.js", pod["containers"][0]["args"])

    def test_rejects_a_wrong_account_or_corrupted_fixture(self):
        with self.assertRaisesRegex(ValueError, "ECR digest"):
            fixture.render(self.commit, self.settings, "123456789013", "metronome-publisher")
        files = fixture.committed_fixture(self.commit)
        files["report.html"] += b"\n"
        with patch.object(fixture, "committed_fixture", return_value=files):
            with self.assertRaisesRegex(ValueError, "committed checksums"):
                fixture.render(self.commit, self.settings, "123456789012", "metronome-publisher")
