"""Compact capability shared with the Next.js guest quotation entry point.

Only its SHA-256 digest is registered in the RFQ row. The 128-bit code is
deterministic per RFQ/org under the current invitation signing key, so a
retry sends the same short URL and key rotation invalidates the old URL.
"""
import base64
import hashlib
import hmac
import json
from datetime import datetime, timezone
from typing import Optional

from fastapi import HTTPException

from apps.api.src.core.security import get_vendor_invite_signing_key


def derive_rfq_share_code(rfq_id: str, org_id: str) -> str:
    identity = json.dumps([rfq_id, org_id], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    raw = hmac.new(get_vendor_invite_signing_key(), b"connect-and-build:rfq-short-share:v1\0" + identity,
                   hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _eligible_code(rfq, requirement) -> Optional[str]:
    if (not rfq or not requirement or not rfq.id or not rfq.org_id
            or requirement.id != rfq.requirement_id or requirement.org_id != rfq.org_id
            or str(rfq.status or "").lower() not in {"open", "issued", "active", "submitted"}
            or str(requirement.status or "").lower() not in {"submitted", "rfq_created", "quoted"}):
        return None
    # rfq_collection imports the webhook window resolver; defer this import
    # to avoid an initialization cycle through the rfq.created payload builder.
    from apps.api.src.core.rfq_collection import rfq_submission_closes_at
    closes = rfq_submission_closes_at(rfq)
    if closes is None or closes <= datetime.now(timezone.utc):
        return None
    try:
        return derive_rfq_share_code(rfq.id, rfq.org_id)
    except HTTPException:
        # An unavailable signer must not create an insecure capability.
        return None


def register_rfq_share_code(rfq, requirement) -> None:
    """Register during the existing RFQ creation/revision transaction."""
    code = _eligible_code(rfq, requirement)
    if code:
        rfq.share_code_hash = hashlib.sha256(code.encode("ascii")).hexdigest()


def registered_rfq_share_url(rfq, requirement, base_url: str) -> Optional[str]:
    """Read-only: do not mint a capability while reading a historical record."""
    code = _eligible_code(rfq, requirement)
    if not code or not base_url or not getattr(rfq, "share_code_hash", None):
        return None
    expected = hashlib.sha256(code.encode("ascii")).hexdigest()
    if not hmac.compare_digest(rfq.share_code_hash, expected):
        return None
    return f"{base_url.rstrip('/')}/q/{code}"
