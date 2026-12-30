import contextlib
import io
import json
import os
import unittest
import urllib.error
from unittest.mock import MagicMock, Mock, patch

import ops_notify


class OpsNotifyHTTPErrorTests(unittest.TestCase):
    def test_http_error_logs_status_without_echoing_response_or_token(self):
        test_url = "https://example.com/events"
        test_token = "fake-unit-token"
        environment = dict(
            zip(
                ("OPS_ALERT_WEBHOOK_URL", "OPS_ALERT_WEBHOOK_TOKEN"),
                (test_url, test_token),
            )
        )

        for status in (400, 403, 404, 500, 503):
            with self.subTest(status=status):
                error = urllib.error.HTTPError(
                    test_url,
                    status,
                    "private response detail",
                    {},
                    None,
                )
                authorization_headers = []

                def fail_with_http_error(request, *args, **kwargs):
                    authorization_headers.append(
                        request.get_header("Authorization")
                    )
                    raise error

                with (
                    patch.dict(os.environ, environment),
                    patch(
                        "ops_notify.urllib.request.urlopen",
                        side_effect=fail_with_http_error,
                    ),
                    contextlib.redirect_stderr(io.StringIO()) as stderr,
                ):
                    self.assertFalse(
                        ops_notify.send_event({"event_id": "test-event"})
                    )

                self.assertEqual(authorization_headers, [f"Bearer {test_token}"])
                self.assertEqual(
                    stderr.getvalue().strip(),
                    f"Operational event delivery failed: HTTP {status}",
                )
                self.assertNotIn("private response detail", stderr.getvalue())
                self.assertNotIn(test_token, stderr.getvalue())



class SageOpsNotifyTests(unittest.TestCase):
    def event(self, **changes):
        return {
            "event_id": "github:Jonathan-Harris1975/MAST:11:1",
            "source": "github_actions", "service": "MAST",
            "event_type": "ci_failed", "title": "private test detail",
            "summary": "private body", "release_id": "a" * 40,
            "url": "https://example.com/private?token=hidden",
            "details": {"secret": "do-not-send"}, **changes,
        }

    def send(self, event, *, status=202, receipt=None, env=None):
        opener = MagicMock()
        response = opener.open.return_value.__enter__.return_value
        response.status = status
        response.read.return_value = json.dumps(receipt if receipt is not None else {
            "ok": True, "accepted": True, "persisted": True,
            "event": {"event_id": event["event_id"]},
        }).encode()
        config = {"OPS_EVENT_GITHUB_SAGE_ENABLED": "true", "OPS_EVENT_GITHUB_TOKEN": "g" * 43,
                  "OPS_ALERT_WEBHOOK_URL": "https://legacy.example/events",
                  "OPS_ALERT_WEBHOOK_TOKEN": "legacy-token",
                  "GITHUB_RUN_ID": "11", "GITHUB_RUN_ATTEMPT": "1"}
        if env:
            config.update(env)
        with patch.dict(os.environ, config, clear=True), patch("ops_notify.urllib.request.build_opener", return_value=opener) as build, patch("ops_notify.urllib.request.urlopen") as legacy:
            result = ops_notify.send_event(event)
            legacy.assert_not_called()
        return result, opener, build

    def test_sage_fixed_endpoint_identity_and_minimal_projection(self):
        result, opener, build = self.send(self.event())
        self.assertTrue(result)
        self.assertIsInstance(build.call_args.args[0], ops_notify._NoRedirect)
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, ops_notify._SAGE_URL)
        self.assertEqual(request.get_header("Authorization"), "Bearer " + "g" * 43)
        payload = json.loads(request.data)
        self.assertEqual(payload["event_id"], self.event()["event_id"])
        self.assertEqual(payload["url"], "https://github.com/Jonathan-Harris1975/MAST/actions/runs/11")
        self.assertEqual(payload["title"], "MAST GitHub Actions failed")
        self.assertNotIn("private", request.data.decode())
        self.assertNotIn("do-not-send", request.data.decode())
        self.assertNotIn("legacy-token", request.data.decode())

    def test_only_exact_202_persisted_identity_accepted(self):
        for status, receipt in [
            (200, {"ok": True, "accepted": True, "persisted": True, "event": {"event_id": self.event()["event_id"]}}),
            (202, {"ok": True, "accepted": True, "persisted": False, "event": {"event_id": self.event()["event_id"]}}),
            (202, {"ok": True, "accepted": True, "persisted": True, "event": {"event_id": "other"}}),
            (202, {"ok": 1, "accepted": True, "persisted": True, "event": {"event_id": self.event()["event_id"]}}),
        ]:
            with self.subTest(status=status, receipt=receipt):
                result, opener, _ = self.send(self.event(), status=status, receipt=receipt)
                self.assertFalse(result)
                opener.open.assert_called_once()

    def test_invalid_or_missing_scope_never_falls_back(self):
        for event, env in [(self.event(service="HIVE"), {}), (self.event(source="mast_runtime"), {}),
                           (self.event(), {"OPS_EVENT_GITHUB_TOKEN": ""}), (self.event(event_id="private-identity"), {})]:
            with self.subTest(event=event, env=env):
                result, opener, build = self.send(event, env=env)
                self.assertFalse(result)
                build.assert_not_called()
                opener.open.assert_not_called()

    def test_deployment_event_is_redacted_and_origin_fixed(self):
        result, opener, _ = self.send(self.event(
            source="koyeb_deployment_watcher", event_type="deployment_watch_timeout",
            event_id="koyeb:MAST:timeout:11",
            details={"deploymentId": "not-found", "status": "pending", "serviceReference": "private"},
        ))
        self.assertTrue(result)
        payload = json.loads(opener.open.call_args.args[0].data)
        self.assertEqual(payload["details"]["status"], "pending")
        self.assertNotIn("serviceReference", payload["details"])
        self.assertEqual(payload["source"], "koyeb_deployment_watcher")

    def test_council_admits_open_status(self):
        result, opener, _ = self.send(self.event(event_type="repository_council_blocked"))
        self.assertTrue(result)
        self.assertEqual(json.loads(opener.open.call_args.args[0].data)["status"], "open")

    def test_redirect_not_followed(self):
        handler = ops_notify._NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, None, {}, "https://other.example"))

    def test_sage_error_does_not_retry_or_fall_back(self):
        opener = MagicMock()
        opener.open.side_effect = urllib.error.URLError("private-error")
        with patch.dict(os.environ, {"OPS_EVENT_GITHUB_SAGE_ENABLED": "true", "OPS_EVENT_GITHUB_TOKEN": "g" * 43}, clear=True), patch("ops_notify.urllib.request.build_opener", return_value=opener), patch("ops_notify.urllib.request.urlopen") as legacy:
            self.assertFalse(ops_notify.send_event(self.event()))
            opener.open.assert_called_once()
            legacy.assert_not_called()

if __name__ == "__main__":
    unittest.main()
