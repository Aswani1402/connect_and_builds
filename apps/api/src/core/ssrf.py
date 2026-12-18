"""Outbound webhook URL validation and SSRF-safe transport helpers."""
from __future__ import annotations

import http.client
import ipaddress
import os
import socket
import ssl
from typing import Callable, List, Optional, Tuple
from urllib.parse import urlsplit


class OutboundUrlError(ValueError):
    """Raised when an outbound webhook destination is not safe to contact."""


MAX_WEBHOOK_URL_LENGTH = 2048
MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024
_BLOCKED_HOSTNAMES = {
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "metadata.google.internal",
    "metadata",
}
_BLOCKED_SUFFIXES = (
    ".localhost",
    ".local",
    ".internal",
    ".localdomain",
    ".home.arpa",
)


def is_production_runtime() -> bool:
    raw = (
        os.getenv("ENVIRONMENT")
        or os.getenv("VERCEL_ENV")
        or os.getenv("VERCEL_TARGET_ENV")
        or ""
    ).strip().lower()
    if raw:
        return raw in {"production", "prod"}
    return False


def _parse_ip(value: str):
    try:
        ip = ipaddress.ip_address(value.strip("[]"))
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip


def is_forbidden_ip(value: str) -> bool:
    ip = _parse_ip(value)
    if ip is None:
        return True
    if (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return True
    try:
        if not ip.is_global:
            return True
    except ValueError:
        return True
    return False


def _validate_hostname_syntax(hostname: str) -> str:
    host = (hostname or "").strip().lower().rstrip(".")
    if not host or len(host) > 253:
        raise OutboundUrlError("Webhook URL host is not permitted.")
    if any(ch in host for ch in (" ", "\\", "\t", "\n", "\r", "/", "@")):
        raise OutboundUrlError("Webhook URL host is not permitted.")
    if host in _BLOCKED_HOSTNAMES or any(host.endswith(sfx) for sfx in _BLOCKED_SUFFIXES):
        raise OutboundUrlError("Webhook URL host is not permitted.")
    if _parse_ip(host) is not None:
        if is_forbidden_ip(host):
            raise OutboundUrlError("Webhook URL host is not permitted.")
        return host
    try:
        ascii_host = host.encode("idna").decode("ascii")
    except Exception as exc:
        raise OutboundUrlError("Webhook URL host is not permitted.") from exc
    if len(ascii_host) > 253 or "." not in ascii_host:
        raise OutboundUrlError("Webhook URL host is not permitted.")
    return ascii_host


def resolve_and_validate_hostname(
    hostname: str,
    port: int,
    *,
    resolver: Optional[Callable] = None,
) -> List[str]:
    resolver = resolver or socket.getaddrinfo
    try:
        infos = resolver(hostname, port, type=socket.SOCK_STREAM)
    except Exception as exc:
        raise OutboundUrlError("Webhook URL host could not be resolved.") from exc
    addresses: List[str] = []
    for info in infos or []:
        try:
            addr = info[4][0]
        except Exception:
            continue
        if not addr:
            continue
        if is_forbidden_ip(addr):
            raise OutboundUrlError("Webhook URL resolves to a non-public address.")
        if addr not in addresses:
            addresses.append(addr)
    if not addresses:
        raise OutboundUrlError("Webhook URL host could not be resolved.")
    return addresses


def validate_outbound_webhook_url(
    raw_url: str,
    *,
    resolve_dns: bool = True,
    resolver: Optional[Callable] = None,
) -> Tuple[str, List[str]]:
    raw = (raw_url or "").strip()
    if not raw or len(raw) > MAX_WEBHOOK_URL_LENGTH:
        raise OutboundUrlError("Webhook URL is not permitted.")
    if any(ch in raw for ch in ("\r", "\n", "\t", "\x00", " ")):
        raise OutboundUrlError("Webhook URL is not permitted.")
    try:
        parsed = urlsplit(raw)
    except Exception as exc:
        raise OutboundUrlError("Webhook URL is not permitted.") from exc
    if parsed.username is not None or parsed.password is not None:
        raise OutboundUrlError("Webhook URL credentials are not permitted.")
    scheme = (parsed.scheme or "").lower()
    prod = is_production_runtime()
    if prod and scheme != "https":
        raise OutboundUrlError("Webhook URL must use HTTPS.")
    if scheme not in {"http", "https"}:
        raise OutboundUrlError("Webhook URL scheme is not permitted.")
    if not parsed.hostname:
        raise OutboundUrlError("Webhook URL host is missing.")
    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise OutboundUrlError("Webhook URL port is invalid.") from exc
    if port < 1 or port > 65535:
        raise OutboundUrlError("Webhook URL port is invalid.")
    host = _validate_hostname_syntax(parsed.hostname)
    if _parse_ip(host) is not None:
        addresses = [host.strip("[]")]
    else:
        if not resolve_dns:
            addresses = []
        else:
            addresses = resolve_and_validate_hostname(host, port, resolver=resolver)
    return raw, addresses


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, pinned_ip, timeout, context):
        super().__init__(host, port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip

    def connect(self):
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout, self.source_address)
        try:
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
        except Exception:
            sock.close()
            raise


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, port, pinned_ip, timeout):
        super().__init__(host, port, timeout=timeout)
        self._pinned_ip = pinned_ip

    def connect(self):
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout, self.source_address)


def post_webhook_safely(
    url: str,
    body_bytes: bytes,
    headers: dict,
    timeout: float = 5.0,
    *,
    max_response_bytes: int = MAX_WEBHOOK_RESPONSE_BYTES,
) -> tuple[int, str]:
    clean_url, addresses = validate_outbound_webhook_url(url, resolve_dns=True)
    parsed = urlsplit(clean_url)
    scheme = (parsed.scheme or "").lower()
    host = parsed.hostname or ""
    port = parsed.port or (443 if scheme == "https" else 80)
    pinned_ip = addresses[0]
    timeout_value = max(0.5, min(float(timeout or 5.0), 15.0))
    conn = None
    try:
        if scheme == "https":
            context = ssl.create_default_context()
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            conn = _PinnedHTTPSConnection(host, port, pinned_ip, timeout_value, context)
        else:
            conn = _PinnedHTTPConnection(host, port, pinned_ip, timeout_value)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        send_headers = dict(headers or {})
        send_headers.setdefault("Host", host if port in (80, 443) else f"{host}:{port}")
        conn.request("POST", path, body=body_bytes, headers=send_headers)
        resp = conn.getresponse()
        declared = resp.getheader("Content-Length")
        if declared:
            try:
                if int(declared) > max_response_bytes:
                    raise OutboundUrlError("Webhook response size limit exceeded.")
            except ValueError:
                pass
        data = resp.read(max_response_bytes)
        text = data.decode("utf-8", errors="replace") if data else ""
        return int(resp.status), text
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
