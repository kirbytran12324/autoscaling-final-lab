"""Copy verified GHCR images into ECR or render a local archive handoff file."""
import argparse
import json
from pathlib import Path
import re
import subprocess

from release_record import unique_keys, validate_release


REGION = "ap-southeast-1"
ARCHIVE_IMAGES = {
    "simulator": "SIMULATOR_IMAGE",
    "explorer-api": "EXPLORER_API_IMAGE",
    "explorer-web": "EXPLORER_WEB_IMAGE",
}


def delivery_record(source, commit, run, attempt, account):
    validate_release(source, commit, run, attempt)
    if not re.fullmatch(r"[0-9]{12}", account):
        raise ValueError("Expected a 12-digit ECR account ID")
    registry = f"{account}.dkr.ecr.{REGION}.amazonaws.com"
    return {
        "schemaVersion": 1,
        "sourceRelease": source,
        "registry": registry,
        "images": {
            name: f"{registry}/metronome-{name}@{source['images'][name].split('@')[1]}"
            for name in ARCHIVE_IMAGES
        },
    }


def tag_digest(account, name, commit):
    result = subprocess.run([
        "aws", "ecr", "describe-images", "--region", REGION, "--registry-id", account,
        "--repository-name", f"metronome-{name}", "--image-ids", f"imageTag={commit}",
        "--query", "imageDetails[0].imageDigest", "--output", "text", "--no-cli-pager",
    ], capture_output=True, text=True, timeout=60)
    if result.returncode:
        if re.search(r"(?:\(ImageNotFoundException\)|^ImageNotFoundException:)", result.stderr, re.MULTILINE):
            return None
        raise ValueError(f"Could not check the ECR tag for {name}")
    digest = result.stdout.strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError(f"ECR returned an invalid digest for {name}")
    return digest


def publish(record, account):
    source = record["sourceRelease"]
    commit = source["commit"]
    missing = []
    for name, reference in record["images"].items():
        observed = tag_digest(account, name, commit)
        if observed is None:
            missing.append(name)
        elif observed != reference.split("@")[1]:
            raise ValueError(f"ECR tag for {name} already points to a different digest")
    for name in missing:
        repository, digest = record["images"][name].split("@")
        subprocess.run([
            "skopeo", "copy", "--all", "--preserve-digests",
            f"docker://{source['images'][name]}", f"docker://{repository}:{commit}",
        ], timeout=300, check=False)
        # Resolve a lost success response or an identical concurrent copy by reading ECR.
        if tag_digest(account, name, commit) != digest:
            raise ValueError(f"ECR did not confirm the verified digest for {name}")


def deployment_env(receipt, settings, commit, run, attempt, account):
    if not isinstance(receipt, dict) or type(receipt.get("schemaVersion")) is not int:
        raise ValueError("Invalid ECR receipt")
    expected = delivery_record(receipt.get("sourceRelease"), commit, run, attempt, account)
    if receipt != expected:
        raise ValueError("ECR receipt must match the verified image digests and destination")
    values = unique_keys(line.split("=", 1) for line in settings.splitlines()
                         if line.strip() and not line.lstrip().startswith("#"))
    values.setdefault("APP_HOSTNAME", "aws.kirbymoto.me")
    patterns = {
        "APP_HOSTNAME": r"(?=.{1,63}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z][a-z0-9-]*[a-z0-9]",
        "ALB_CERTIFICATE_ARN": rf"arn:aws:acm:{REGION}:{account}:certificate/[0-9a-f]{{8}}-(?:[0-9a-f]{{4}}-){{3}}[0-9a-f]{{12}}",
        "ALB_SECURITY_GROUP_ID": r"sg-[0-9a-f]{17}",
        "ALB_PRIVATE_SUBNET_IDS": r"subnet-[0-9a-f]{17},subnet-[0-9a-f]{17}",
        "DYNAMODB_TABLE_NAME": r"[A-Za-z0-9_.-]{3,255}",
        "TOURNAMENT_REPORT_BUCKET": rf"metronome-lab-reports-{account}-{REGION}",
    }
    if set(values) - (set(patterns) | set(ARCHIVE_IMAGES.values())):
        raise ValueError("Unexpected archive deployment setting")
    for key, pattern in patterns.items():
        if not re.fullmatch(pattern, values.get(key, "")):
            raise ValueError(f"Missing or invalid {key}")
    if len(set(values["ALB_PRIVATE_SUBNET_IDS"].split(","))) != 2:
        raise ValueError("Supply two distinct ALB subnets")
    return "".join(f"{key}={value}\n" for key, value in {
        **{key: values[key] for key in patterns},
        **{key: receipt["images"][name] for name, key in ARCHIVE_IMAGES.items()},
    }.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["verify", "publish", "overlay"])
    parser.add_argument("record", type=Path)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--run", required=True)
    parser.add_argument("--attempt", required=True)
    parser.add_argument("--account", required=True)
    parser.add_argument("--settings", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        record = json.loads(args.record.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_keys)
        if args.mode == "verify":
            delivery_record(record, args.commit, args.run, args.attempt, args.account)
            return
        if not args.output or args.output.exists():
            raise ValueError("Specify a new output file")
        if args.mode == "publish":
            record = delivery_record(record, args.commit, args.run, args.attempt, args.account)
            publish(record, args.account)
            content = json.dumps(record, indent=2) + "\n"
        else:
            if not args.settings:
                raise ValueError("Provide the archive settings file")
            content = deployment_env(record, args.settings.read_text(encoding="utf-8-sig"),
                                     args.commit, args.run, args.attempt, args.account)
        with args.output.open("x", encoding="utf-8", newline="\n") as output:
            output.write(content)
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"ECR handoff refused: {error}\n")


if __name__ == "__main__":
    main()
