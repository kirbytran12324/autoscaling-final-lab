from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from runpy import run_path
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock


publish = run_path(str(Path(__file__).resolve().parents[1] / "publish-ghcr-image.py"))["publish"]


class GHCRPublishTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.archive = Path(temporary.name) / "simulator.oci.tar"
        self.manifest = b'{"schemaVersion":2}'
        manifest_hash = sha256(self.manifest).hexdigest()
        self.digest = f"sha256:{manifest_hash}"
        index = json.dumps({"manifests": [{"digest": self.digest,
                                          "mediaType": "application/vnd.oci.image.manifest.v1+json"}]}).encode()
        with tarfile.open(self.archive, "w") as layout:
            for name, body in (("index.json", index), (f"blobs/sha256/{manifest_hash}", self.manifest)):
                entry = tarfile.TarInfo(name)
                entry.size = len(body)
                layout.addfile(entry, BytesIO(body))
        self.archive.with_name("simulator.manifest-digest").write_text(self.digest + "\n")
        Path(f"{self.archive}.sha256").write_text(sha256(self.archive.read_bytes()).hexdigest() + "\n")

    def run_publish(self, *responses):
        mock = Mock(side_effect=responses)
        return mock, lambda: publish(self.archive, "example", "simulator", "a" * 40, run=mock)

    def test_missing_tag_is_copied_once_and_verified(self):
        absent = subprocess.CompletedProcess([], 1, b"", b"manifest unknown")
        present = subprocess.CompletedProcess([], 0, self.manifest, b"")
        mock, call = self.run_publish(absent, subprocess.CompletedProcess([], 0), present)
        self.assertEqual(call()["image"], f"ghcr.io/example/metronome-simulator@{self.digest}")
        args = mock.call_args_list[1].args[0]
        self.assertEqual(args[:4], ["skopeo", "copy", "--all", "--preserve-digests"])
        self.assertEqual(mock.call_count, 3)

    def test_existing_matching_tag_is_never_copied(self):
        mock, call = self.run_publish(subprocess.CompletedProcess([], 0, self.manifest, b""))
        self.assertEqual(call()["commit"], "a" * 40)
        self.assertEqual(mock.call_count, 1)

    def test_copy_must_be_visible_at_the_tested_digest(self):
        absent = subprocess.CompletedProcess([], 1, b"", b"manifest unknown")
        modified = subprocess.CompletedProcess([], 0, b"different", b"")
        mock, call = self.run_publish(absent, subprocess.CompletedProcess([], 0), modified)
        with self.assertRaisesRegex(RuntimeError, "does not match tested digest"):
            call()
        self.assertEqual(mock.call_count, 3)

    def test_conflict_and_registry_errors_never_copy(self):
        for result in (subprocess.CompletedProcess([], 0, b"different", b""),
                       subprocess.CompletedProcess([], 1, b"", b"unauthorized")):
            mock, call = self.run_publish(result)
            with self.assertRaises(RuntimeError):
                call()
            self.assertEqual(mock.call_count, 1)

    def test_archive_mismatch_never_contacts_registry(self):
        self.archive.write_bytes(b"changed")
        mock, call = self.run_publish()
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            call()
        mock.assert_not_called()
