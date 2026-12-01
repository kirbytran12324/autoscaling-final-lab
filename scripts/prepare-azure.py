"""Create reviewable deployment overlays without modifying local lab manifests."""
import argparse
import json
from pathlib import Path
import re
import shutil
from urllib.parse import urlsplit

from release_record import unique_keys, validate_release

ROOT = Path(__file__).resolve().parents[1]
REPLAY_ASSET_RELEASE = "c0f6bfc-2026-10-05"
IMAGE_PLACEHOLDER = re.compile(r"(?m)^(    newName: )metronomelab\.azurecr\.io/metronome-([a-z-]+)\n    newTag: REPLACE_WITH_COMMIT_SHA$")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", required=True, help="ACR login server, e.g. mylab.azurecr.io")
    parser.add_argument("--release-record", required=True, type=Path, help="Verified GHCR release.json artifact")
    parser.add_argument("--commit", required=True, help="Expected release commit SHA")
    parser.add_argument("--run", required=True, help="Expected release workflow run ID")
    parser.add_argument("--attempt", required=True, help="Expected release workflow attempt")
    parser.add_argument(
        "--asset-base-url",
        required=True,
        help="Versioned HTTPS replay asset directory, including the trailing slash",
    )
    parser.add_argument("--output", required=True, type=Path, help="New output directory")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9]{5,50}\.azurecr\.io", args.registry):
        parser.error("registry must be a lowercase Azure Container Registry login server")
    try:
        release = json.loads(args.release_record.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_keys)
        validate_release(release, args.commit, args.run, args.attempt)
    except (OSError, ValueError) as error:
        parser.error(f"invalid release record: {error}")
    asset_url = urlsplit(args.asset_base_url)
    if (
        asset_url.scheme != "https"
        or not asset_url.hostname
        or asset_url.username
        or asset_url.password
        or asset_url.query
        or asset_url.fragment
        or not asset_url.path.endswith(f"/{REPLAY_ASSET_RELEASE}/")
        or any(ord(character) < 32 for character in args.asset_base_url)
    ):
        parser.error(
            "asset-base-url must be the pinned HTTPS release directory "
            "without credentials, query, or fragment"
        )
    output = args.output.resolve()
    if output.is_relative_to(ROOT / "k8s"):
        parser.error("output must be outside the source k8s tree")
    if output.exists():
        parser.error("output already exists; choose a new directory for this release")
    explorer_relative = Path("k8s/azure/app/explorer.yaml")
    explorer_source = (ROOT / explorer_relative).read_text(encoding="utf-8")
    placeholder = '"REPLACE_WITH_REPLAY_ASSET_BASE_URL"'
    if explorer_source.count(placeholder) != 1:
        parser.error("Azure explorer manifest must contain exactly one replay asset URL placeholder")
    def pin_image(match):
        key = match[2]
        digest = release["images"][key].split("@", 1)[1]
        return f"{match[1]}{args.registry}/metronome-{key}\n    digest: {digest}"

    azure_kustomizations = {}
    for path in (ROOT / "k8s" / "azure").rglob("kustomization.yaml"):
        source = path.read_text(encoding="utf-8")
        try:
            rendered = IMAGE_PLACEHOLDER.sub(pin_image, source)
        except KeyError as error:
            parser.error(f"unexpected image placeholder in {path.name}: {error}")
        if "metronomelab.azurecr.io/" in rendered or "REPLACE_WITH_COMMIT_SHA" in rendered:
            parser.error(f"unresolved image placeholder in {path}")
        azure_kustomizations[path.relative_to(ROOT)] = rendered

    shutil.copytree(ROOT / "k8s", output / "k8s")
    for relative, source in azure_kustomizations.items():
        (output / relative).write_text(source, encoding="utf-8", newline="\n")
    explorer = output / explorer_relative
    explorer.write_text(explorer_source.replace(placeholder, json.dumps(args.asset_base_url)), encoding="utf-8", newline="\n")
    print(f"Prepared {output / 'k8s' / 'azure'}")
    print("Render and review each overlay; this command does not contact Azure or Kubernetes.")


if __name__ == "__main__":
    main()
