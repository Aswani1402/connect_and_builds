"""Invoke the authenticated, due-only Connect and Build production scheduler.

This is intentionally fixed to the first-party deployment. It never prints the
secret, response body, RFQ identifiers or webhook payloads and refuses redirects.
"""
import json
import os
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

URL = "https://connectandbuilds.vercel.app/api/v1/integrations/webhooks/dispatch-due"
MAX_RESPONSE = 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def dispatch(secret, opener=None):
    secret = str(secret or "").strip()
    if not secret or any(ord(c) < 32 or ord(c) == 127 for c in secret):
        raise ValueError("Missing or invalid CRON_SECRET")
    request = Request(URL, headers={
        "Authorization": "Bearer " + secret,
        "Accept": "application/json",
        "Cache-Control": "no-cache",
    }, method="GET")
    opener = opener or build_opener(NoRedirect())
    try:
        with opener.open(request, timeout=90) as response:
            if response.status != 200:
                raise RuntimeError("Scheduler returned HTTP " + str(response.status))
            raw = response.read(MAX_RESPONSE + 1)
    except HTTPError as exc:
        raise RuntimeError("Scheduler returned HTTP " + str(exc.code)) from None
    except (URLError, OSError, TimeoutError):
        raise RuntimeError("Scheduler request failed or timed out") from None
    if len(raw) > MAX_RESPONSE:
        raise RuntimeError("Scheduler response exceeded expected size")
    try:
        data = json.loads(raw)
    except (UnicodeError, ValueError):
        raise RuntimeError("Scheduler returned invalid JSON") from None
    if not isinstance(data, dict) or data.get("status") != "success":
        raise RuntimeError("Scheduler did not confirm a successful dispatch")
    counts = {}
    for name in ("dispatched_count", "retried_deliveries"):
        count = data.get(name)
        if type(count) is not int or count < 0:
            raise RuntimeError("Scheduler response is missing valid dispatch counts")
        counts[name] = count
    recovery = data.get("digest_recovery")
    if isinstance(recovery, dict) and recovery.get("error"):
        raise RuntimeError("Digest recovery reported an error; inspect server logs")
    return counts


if __name__ == "__main__":
    try:
        result = dispatch(os.environ.get("CRON_SECRET"))
    except (ValueError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
    print("Scheduler accepted:", json.dumps(result, sort_keys=True))
