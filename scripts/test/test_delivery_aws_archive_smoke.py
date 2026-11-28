"""Check the AWS archive smoke contract using scripted HTTP responses."""
from hashlib import sha256
import json
from pathlib import Path
import runpy
from subprocess import CompletedProcess
import unittest


ROOT = Path(__file__).resolve().parents[2]
verify = runpy.run_path(ROOT / "scripts/verify-aws-archive.py")["verify"]
ORIGIN = "https://archive.example.net"
RUN_ID = "sample-32-002"
RUN = {"runId": RUN_ID, "status": "completed", "hasReport": True, "matchCount": 2}
REPORT = b"<html><body>Reviewed fixture</body></html>"
DIGEST = sha256(REPORT).hexdigest()


class ArchiveSmokeTests(unittest.TestCase):
    def requests(self, *, second_match="match-2", report=REPORT, attachment=True):
        body_by_url = {
            "/": b'<div id="root"></div>',
            "/api/runs": {"runs": [RUN]},
            f"/api/runs/{RUN_ID}": {"run": RUN},
            f"/api/runs/{RUN_ID}/matches?limit=1": {
                "items": [{"matchId": "match-1"}], "total": 2, "nextCursor": "a+/=",
            },
            f"/api/runs/{RUN_ID}/matches?limit=1&cursor=a%2B%2F%3D": {
                "items": [{"matchId": second_match}], "total": 2, "nextCursor": None,
            },
            f"/api/runs/{RUN_ID}/report": report,
        }
        commands = []

        def run(command, **options):
            commands.append(command)
            path = command[-1].removeprefix(ORIGIN)
            content = body_by_url[path]
            if isinstance(content, dict):
                content = json.dumps(content).encode()
                headers = b"content-type: application/json"
            else:
                headers = b"content-type: text/html"
            if attachment and path.endswith("/report"):
                headers += f'\r\ncontent-disposition: attachment; filename="{RUN_ID}-report.html"'.encode()
            Path(command[command.index("--output") + 1]).write_bytes(content)
            return CompletedProcess(command, 0,
                                    b"HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200\r\n"
                                    + headers + b"\r\n\r\n", b"")

        return run, commands

    def test_verifies_report_and_keeps_canonical_tls_through_preview(self):
        run, commands = self.requests()
        verify(ORIGIN, RUN_ID, DIGEST, "d123.cloudfront.net", run)
        self.assertEqual(len(commands), 6)
        for command in commands:
            self.assertEqual(command[:2], ["curl", "-q"])
            self.assertIn("--ipv4", command)
            self.assertIn("archive.example.net:443:d123.cloudfront.net:443", command)
            self.assertTrue(command[-1].startswith(ORIGIN + "/"))

    def test_rejects_duplicate_matches_nonattachment_and_wrong_report(self):
        cases = [
            ({"second_match": "match-1"}, "pagination"),
            ({"attachment": False}, "attachment"),
            ({"report": b"<html>Other bytes</html>"}, "SHA-256"),
        ]
        for settings, error in cases:
            with self.subTest(settings=settings):
                run, _ = self.requests(**settings)
                with self.assertRaisesRegex(ValueError, error):
                    verify(ORIGIN, RUN_ID, DIGEST, run=run)

    def test_bad_input_does_not_start_curl(self):
        run, commands = self.requests()
        for origin, run_id, digest, preview in [
            ("http://archive.example.net", RUN_ID, DIGEST, None),
            (ORIGIN, "../unsafe", DIGEST, None),
            (ORIGIN, RUN_ID, "invalid", None),
            (ORIGIN, RUN_ID, DIGEST, "wrong.example.net"),
        ]:
            with self.assertRaises(ValueError):
                verify(origin, run_id, digest, preview, run)
        self.assertEqual(commands, [])
