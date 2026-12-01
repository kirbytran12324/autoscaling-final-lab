"""Publish a tested OCI archive to its immutable GHCR commit tag."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tarfile


IMAGE_NAMES = ("simulator", "explorer-api", "explorer-web", "load-test", "control-api")
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")


def read_archive_digest(archive):
    if not archive.name.endswith(".oci.tar"):
        raise ValueError("Expected a tested .oci.tar archive")
    checksum_file = Path(f"{archive}.sha256")
    with archive.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    if checksum != checksum_file.read_text(encoding="utf-8").strip():
        raise ValueError("Tested archive checksum mismatch")
    digest_file = archive.with_name(f"{archive.name.removesuffix('.oci.tar')}.manifest-digest")
    expected = digest_file.read_text(encoding="utf-8").strip()
    if not DIGEST.fullmatch(expected):
        raise ValueError("Invalid tested image digest")
    with tarfile.open(archive, "r:") as layout:
        with layout.extractfile("index.json") as index:
            descriptors = json.load(index)["manifests"]
        if (len(descriptors) != 1 or descriptors[0].get("mediaType") != MANIFEST or
                descriptors[0].get("digest") != expected):
            raise ValueError("Tested OCI archive must contain one matching image manifest")
        with layout.extractfile(f"blobs/sha256/{expected.split(':')[1]}") as manifest:
            actual = f"sha256:{hashlib.file_digest(manifest, 'sha256').hexdigest()}"
        if actual != expected:
            raise ValueError("Tested archive manifest bytes do not match the expected digest")
    return expected


def registry_digest(reference, run):
    result = run(["skopeo", "inspect", "--raw", f"docker://{reference}"], capture_output=True)
    if result.returncode == 0:
        return f"sha256:{hashlib.sha256(result.stdout).hexdigest()}"
    error = result.stderr.decode(errors="replace").lower()
    if re.search(r"\b(?:manifest unknown|name unknown)\b", error):
        return None
    raise RuntimeError(f"GHCR inspection failed for {reference}")


def publish(archive, owner, name, commit, run=subprocess.run):
    if (name not in IMAGE_NAMES or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", owner) or
            not re.fullmatch(r"[0-9a-f]{40}", commit)):
        raise ValueError("Invalid GHCR owner, component or source commit")
    expected = read_archive_digest(archive)
    repository = f"ghcr.io/{owner}/metronome-{name}"
    reference = f"{repository}:{commit}"
    current = registry_digest(reference, run)
    if current is None:
        run(["skopeo", "copy", "--all", "--preserve-digests", f"oci-archive:{archive}",
             f"docker://{reference}"], check=True)
        current = registry_digest(reference, run)
    if current != expected:
        raise RuntimeError(f"GHCR commit tag {reference} does not match tested digest {expected}")
    return {"name": name, "commit": commit, "image": f"{repository}@{expected}"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--name", required=True, choices=IMAGE_NAMES)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--record", required=True, type=Path)
    args = parser.parse_args()
    try:
        record = publish(args.archive, args.owner, args.name, args.commit)
    except (KeyError, OSError, RuntimeError, TypeError, ValueError,
            subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"{error}\n")
    args.record.parent.mkdir(parents=True, exist_ok=True)
    args.record.write_text(json.dumps(record) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
