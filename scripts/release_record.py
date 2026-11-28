"""Shared contract for the verified GHCR release artifact."""
import re


REPOSITORY = "kirbytran12324/autoscaling-final-lab"
IMAGE_NAMES = {"simulator", "explorer-api", "explorer-web", "control-api", "load-test"}


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON key: {key}")
        result[key] = value
    return result


def validate_release(record, commit, run, attempt):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected commit must be a full lowercase Git SHA")
    if not re.fullmatch(r"[1-9][0-9]*", run) or not re.fullmatch(r"[1-9][0-9]*", attempt):
        raise ValueError("Expected run and attempt must be positive integers")
    if not isinstance(record, dict) or type(record.get("schemaVersion")) is not int or record["schemaVersion"] != 1:
        raise ValueError("Unsupported release schema")
    expected_url = f"https://github.com/{REPOSITORY}/actions/runs/{run}"
    if (record.get("commit"), record.get("workflowRun"), record.get("workflowAttempt")) != (commit, expected_url, attempt):
        raise ValueError("Release commit, workflow run or attempt does not match expectations")
    images = record.get("images")
    if not isinstance(images, dict) or set(images) != IMAGE_NAMES:
        raise ValueError("Release must contain exactly the five expected images")
    for name, reference in images.items():
        prefix = f"ghcr.io/kirbytran12324/metronome-{name}@sha256:"
        if not isinstance(reference, str) or not re.fullmatch(re.escape(prefix) + r"[0-9a-f]{64}", reference):
            raise ValueError(f"Unexpected repository or invalid digest for {name}")
    return images["simulator"]
