"""Verify the manual Azure renderer preserves reviewed release digests."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/prepare-azure.py"
RELEASE_COMMIT = "a" * 40
IMAGES = {name: f"ghcr.io/kirbytran12324/metronome-{name}@sha256:{index:064x}"
          for index, name in enumerate(["simulator", "explorer-api", "explorer-web", "control-api", "load-test"], 1)}


class AzurePrepareTests(unittest.TestCase):
    def test_renders_release_digests_and_refuses_a_different_attempt(self):
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "release.json"
            receipt.write_text(json.dumps({"schemaVersion": 1, "commit": RELEASE_COMMIT,
                                           "workflowRun": "https://github.com/kirbytran12324/autoscaling-final-lab/actions/runs/42",
                                           "workflowAttempt": "3", "images": IMAGES}), encoding="utf-8")
            output = Path(directory) / "azure-output"
            inputs = [sys.executable, str(SCRIPT), "--registry", "mylab.azurecr.io", "--release-record", str(receipt),
                      "--commit", RELEASE_COMMIT, "--run", "42", "--output", str(output), "--asset-base-url",
                      "https://example.blob.core.windows.net/replay/c0f6bfc-2026-10-05/", "--attempt"]
            rejected = subprocess.run([*inputs, "2"], capture_output=True, text=True, timeout=20)
            self.assertIn("does not match expectations", rejected.stderr)
            self.assertFalse(output.exists())

            rendered = subprocess.run([*inputs, "3"], capture_output=True, text=True, timeout=20)
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            azure = output / "k8s/azure"
            for overlay, names in {"app": ["simulator", "explorer-api", "explorer-web"], "runner": ["simulator"],
                                   "export": ["simulator"], "import": ["simulator"], "load-test": ["load-test"]}.items():
                kustomization = (azure / overlay / "kustomization.yaml").read_text(encoding="utf-8")
                self.assertNotIn("newTag:", kustomization)
                for name in names:
                    self.assertIn(f"newName: mylab.azurecr.io/metronome-{name}\n    digest: {IMAGES[name].split('@')[1]}", kustomization)

            explorer = (azure / "app/explorer.yaml").read_text(encoding="utf-8")
            self.assertIn('"https://example.blob.core.windows.net/replay/c0f6bfc-2026-10-05/"', explorer)
