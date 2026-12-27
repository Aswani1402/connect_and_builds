import io
import json
import unittest
from unittest.mock import Mock
from urllib.error import HTTPError, URLError
from scripts.run_rfq_scheduler import URL, NoRedirect, dispatch


class Response(io.BytesIO):
    status = 200


class SchedulerTest(unittest.TestCase):
    def setUp(self):
        self.opener = Mock()
        self.opener.open.return_value = Response(json.dumps({
            "status": "success", "dispatched_count": 2, "retried_deliveries": 1,
            "jobs": [{"id": "private"}],
        }).encode())

    def test_authorized_due_only_request_and_safe_output(self):
        self.assertEqual(dispatch("xyz", self.opener),
                         {"dispatched_count": 2, "retried_deliveries": 1})
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, URL)
        self.assertEqual(req.get_method(), "GET")
        self.assertEqual(req.get_header("Authorization"), "Bearer xyz")
        self.assertEqual(self.opener.open.call_args.kwargs["timeout"], 90)

    def test_missing_secret_fails_without_request(self):
        for secret in (None, "", "bad\nheader"):
            with self.assertRaises(ValueError):
                dispatch(secret, self.opener)
        self.opener.open.assert_not_called()

    def test_redirect_refused(self):
        self.assertIsNone(NoRedirect().redirect_request(
            None, None, 302, "", {}, "https://another.example/"))

    def test_http_errors_do_not_disclose_response_body(self):
        for code in (302, 401, 503):
            self.opener.open.side_effect = HTTPError(
                URL, code, "secret response", {}, None)
            with self.assertRaisesRegex(RuntimeError, f"HTTP {code}"):
                dispatch("xyz", self.opener)

    def test_network_error_redacted(self):
        self.opener.open.side_effect = URLError("could contain secret")
        with self.assertRaisesRegex(RuntimeError, "^Scheduler request failed or timed out$"):
            dispatch("xyz", self.opener)

    def test_invalid_json_or_unsuccessful_response_fails(self):
        for body in (b"<html>login</html>", b'{"status":"error"}',
                     b'{"status":"success","dispatched_count":-1,"retried_deliveries":0}',
                     b'{"status":"success","dispatched_count":0,"retried_deliveries":0,"digest_recovery":{"error":"failed"}}'):
            self.opener.open.return_value = Response(body)
            with self.assertRaises(RuntimeError):
                dispatch("xyz", self.opener)


if __name__ == "__main__":
    unittest.main()
