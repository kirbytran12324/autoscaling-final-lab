"""Verify a known AWS archive run through its HTTPS dashboard."""
import argparse
from hashlib import file_digest
from http.client import parse_headers
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlencode, urlsplit


MAX_REPORT_BYTES = 64 * 1024 * 1024
MAX_PAGE_BYTES = 4 * 1024 * 1024


def verify(url, run_id, report_sha256, connect_to=None, run=subprocess.run):
    origin = urlsplit(url)
    if (origin.scheme != "https" or not re.fullmatch(r"[a-z0-9.-]+", origin.hostname or "") or
            origin.port not in (None, 443) or
            origin.username is not None or origin.password is not None or origin.path not in ("", "/") or
            origin.query or origin.fragment):
        raise ValueError("Supply the dashboard HTTPS origin")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", run_id):
        raise ValueError("Supply a valid archived run ID")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", report_sha256):
        raise ValueError("Supply the known report's 64-character SHA-256")

    # Keep the canonical URL and TLS verification when bypassing Route 53.
    command = ["curl", "-q", "--silent", "--show-error", "--proto", "=https",
               "--connect-timeout", "10", "--max-time", "65", "--dump-header", "-"]
    if connect_to:
        if not re.fullmatch(r"[a-z0-9]+\.cloudfront\.net", connect_to):
            raise ValueError("Supply the CloudFront distribution hostname")
        command += ["--ipv4", "--connect-to", f"{origin.hostname}:443:{connect_to}:443"]

    route = f"/api/runs/{run_id}"
    with TemporaryDirectory(prefix="aws-archive-smoke-") as temporary:
        body = Path(temporary) / "body"

        def get(path, maximum=MAX_PAGE_BYTES):
            response = run([*command, "--max-filesize", str(maximum), "--output", str(body),
                            f"https://{origin.hostname}{path}"], capture_output=True, timeout=70)
            if response.returncode:
                raise ValueError(f"GET {path.split('?')[0]} failed: {response.stderr.decode(errors='replace').strip()}")
            # A proxy can add a CONNECT header block before the HTTP response.
            status, _, fields = response.stdout.strip().rsplit(b"\r\n\r\n", 1)[-1].partition(b"\r\n")
            if not re.fullmatch(rb"HTTP/\d(?:\.\d)? 200(?: .*)?", status):
                raise ValueError(f"GET {path.split('?')[0]} returned {status.decode(errors='replace')}")
            headers = parse_headers(BytesIO(fields))
            if body.stat().st_size > maximum:
                raise ValueError(f"Response exceeded {maximum} bytes")
            return headers

        def get_json(path):
            if get(path).get_content_type() != "application/json":
                raise ValueError(f"Expected JSON from {path.split('?')[0]}")
            return json.loads(body.read_bytes())

        if get("/").get_content_type() != "text/html" or b'id="root"' not in body.read_bytes():
            raise ValueError("The dashboard HTML did not load")
        catalog = get_json("/api/runs")["runs"]
        summary = next((entry for entry in catalog if entry["runId"] == run_id), None)
        if not summary or summary["status"] != "completed" or summary["hasReport"] is not True:
            raise ValueError(f"Completed run {run_id} with a report is missing from the catalog")
        detail = get_json(route)["run"]
        if detail["runId"] != run_id or detail["status"] != "completed" or detail["hasReport"] is not True:
            raise ValueError(f"Unexpected detail for {run_id}")

        matches = f"{route}/matches?limit=1"
        first = get_json(matches)
        cursor = first["nextCursor"]
        if not isinstance(cursor, str) or not cursor or type(first["total"]) is not int or first["total"] < 2:
            raise ValueError("The archived run must expose a second page of matches")
        second = get_json(f"{matches}&{urlencode({'cursor': cursor})}")
        if (len(first["items"]) != 1 or len(second["items"]) != 1 or
                second["total"] != first["total"] or first["total"] != detail["matchCount"] or
                first["items"][0]["matchId"] == second["items"][0]["matchId"]):
            raise ValueError("Match pagination did not preserve distinct results and the tournament total")

        headers = get(f"{route}/report", MAX_REPORT_BYTES)
        if (headers.get_content_type() != "text/html" or headers.get_content_disposition() != "attachment" or
                headers.get_filename() != f"{run_id}-report.html"):
            raise ValueError("The report response is missing its expected HTML attachment")
        with body.open("rb") as report:
            if file_digest(report, "sha256").hexdigest() != report_sha256.lower():
                raise ValueError("The report does not match the expected SHA-256")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Canonical dashboard HTTPS origin")
    parser.add_argument("--run-id", required=True, help="Known completed archive run")
    parser.add_argument("--report-sha256", required=True, help="SHA-256 of the published report")
    parser.add_argument("--connect-to", help="CloudFront distribution hostname for a DNS-free preview")
    args = parser.parse_args()
    try:
        verify(args.url, args.run_id, args.report_sha256, args.connect_to)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        parser.exit(1, f"AWS archive verification failed: {error}\n")
    print(f"Verified {args.run_id}, two match pages and the report SHA-256 at {args.url}.")


if __name__ == "__main__":
    main()
