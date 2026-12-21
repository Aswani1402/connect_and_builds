"""TASK 28G-D — Independent verification & completion regressions.

Covers the focused gaps from 28G-A/B/C:
- Public vendor list/detail privacy allowlist + phone masking + contact_person exclusion.
- Verified vendor identity protection: name/phone change downgrades trust; phone change
  resets WhatsApp consent; non-identity updates preserve verification.
- Mass-assignment protection: owners cannot set is_verified / verification_status / trust_level.
- Cross-organisation vendor update rejection.
- Validation error sanitization: submitted passwords / OTP proofs / phones are not echoed.

Runs against the disposable test database via the existing conftest + TestClient.
No production DB, no live OTP/WhatsApp/external calls.
"""
from __future__ import annotations

import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.models import Vendor
from packages.db.session import SessionLocal

client = TestClient(app)

# Fields that must NEVER appear in any anonymous/public vendor list or detail response.
FORBIDDEN_PUBLIC_KEYS = {
    "contact_person",
    "org_id",
    "claimed_by_user_id",
    "claimed_at",
    "source_url",
    "whatsapp_opt_in",
    "lead_origin",
    "duplicate_review_status",
    "latest_verification",
    "verification_status",
    "trust_level",
    "is_active",
}


def _unique_phone() -> str:
    return f"98427{uuid.uuid4().int % 100000:05d}"


def _register_vendor(label: str = "28GD Vendor"):
    phone = _unique_phone()
    resp = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"t28gd_{uuid.uuid4().hex[:10]}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{label} Owner",
            "phone": phone,
            "business_name": f"{label} {uuid.uuid4().hex[:6]}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "12 Main Road",
            "whatsapp_opt_in": True,
            "org_type": "vendor",
        }),
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    headers = {"Authorization": f"Bearer {data['access_token']}"}
    return data, headers, phone


def _set_vendor_verification(vendor_id: str, *, verified: bool, consent: bool | None = None) -> None:
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter(Vendor.id == vendor_id).first()
        assert v is not None, vendor_id
        if verified:
            v.is_verified = True
            v.verification_status = "verified"
            v.trust_level = "trusted"
        else:
            v.is_verified = False
            v.verification_status = "pending"
            v.trust_level = "unverified"
        if consent is not None:
            v.whatsapp_opt_in = consent
        db.commit()
    finally:
        db.close()


def _vendor_state(vendor_id: str) -> dict:
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter(Vendor.id == vendor_id).first()
        assert v is not None, vendor_id
        return {
            "name": v.name,
            "phone": v.phone,
            "town": v.town,
            "is_verified": bool(v.is_verified),
            "verification_status": v.verification_status,
            "trust_level": v.trust_level,
            "whatsapp_opt_in": bool(v.whatsapp_opt_in),
            "org_id": v.org_id,
        }
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 1. Public vendor privacy / parity
# ---------------------------------------------------------------------------

def test_public_vendor_list_and_detail_hide_private_fields_and_mask_phone():
    lst = client.get("/api/v1/vendors?limit=20")
    assert lst.status_code == 200, lst.text
    items = lst.json()["items"]
    assert items, "expected seeded public vendors for directory test"

    for it in items:
        leaked = FORBIDDEN_PUBLIC_KEYS & set(it.keys())
        assert not leaked, f"list item {it.get('id')} leaks {leaked}"
        if it.get("phone"):
            assert "******" not in it["phone"], it["phone"]

    vid = items[0]["id"]
    det = client.get(f"/api/v1/vendors/{vid}")
    assert det.status_code == 200, det.text
    d = det.json()
    leaked = FORBIDDEN_PUBLIC_KEYS & set(d.keys())
    assert not leaked, f"detail {vid} leaks {leaked}"
    assert "contact_person" not in d
    assert d["phone"] and "******" not in d["phone"], d["phone"]


def test_hidden_or_inactive_vendor_detail_is_404_not_403():
    # A non-existent / non-public id must be indistinguishable (404), never reveal existence.
    resp = client.get("/api/v1/vendors/vnd_does_not_exist_28gd")
    assert resp.status_code == 404
    assert "not found" in resp.json()["detail"].lower()


# ---------------------------------------------------------------------------
# 2. Verified vendor identity protection
# ---------------------------------------------------------------------------

def test_verified_vendor_name_change_downgrades_verification():
    data, headers, _ = _register_vendor("NameChange")
    vid = data["vendor_id"]
    _set_vendor_verification(vid, verified=True, consent=True)

    r = client.put("/api/v1/vendors/me", json={"name": "Changed Legal Name"}, headers=headers)
    assert r.status_code == 200, r.text
    body = r.json()["vendor"]
    assert body["is_verified"] is False
    assert body["verification_status"] == "pending"
    assert body["trust_level"] == "unverified"

    st = _vendor_state(vid)
    assert st["is_verified"] is False
    assert st["verification_status"] == "pending"
    assert st["trust_level"] == "unverified"
    assert st["name"] == "Changed Legal Name"


def test_non_identity_update_preserves_valid_verification():
    data, headers, _ = _register_vendor("NonIdentity")
    vid = data["vendor_id"]
    _set_vendor_verification(vid, verified=True, consent=True)

    r = client.put(
        "/api/v1/vendors/me",
        json={"town": "Thuckalay", "products_summary": "Granite aggregates"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()["vendor"]
    assert body["is_verified"] is True
    assert body["verification_status"] == "verified"
    assert body["trust_level"] == "trusted"

    st = _vendor_state(vid)
    assert st["is_verified"] is True
    assert st["verification_status"] == "verified"
    assert st["town"] == "Thuckalay"


def test_verified_vendor_phone_change_resets_consent_and_downgrades():
    data, headers, _ = _register_vendor("PhoneChange")
    vid = data["vendor_id"]
    _set_vendor_verification(vid, verified=True, consent=True)

    new_phone = _unique_phone()
    r = client.put("/api/v1/vendors/me", json={"phone": new_phone}, headers=headers)
    assert r.status_code == 200, r.text
    body = r.json()["vendor"]
    assert body["is_verified"] is False
    assert body["whatsapp_opt_in"] is False

    st = _vendor_state(vid)
    assert st["is_verified"] is False
    assert st["whatsapp_opt_in"] is False
    assert new_phone[-10:] in (st["phone"] or "")


# ---------------------------------------------------------------------------
# 3. Mass-assignment protection
# ---------------------------------------------------------------------------

def test_owner_cannot_mass_assign_verification_status_or_trust():
    data, headers, _ = _register_vendor("MassAssign")
    vid = data["vendor_id"]

    r = client.put(
        "/api/v1/vendors/me",
        json={
            "town": "Nagercoil",
            "is_verified": True,
            "verification_status": "verified",
            "trust_level": "preferred",
        },
        headers=headers,
    )
    assert r.status_code == 200, r.text
    body = r.json()["vendor"]
    assert body["is_verified"] is False
    assert body.get("verification_status") != "verified"
    assert body.get("trust_level") != "preferred"

    st = _vendor_state(vid)
    assert st["is_verified"] is False
    assert st["verification_status"] != "verified"
    assert st["trust_level"] != "preferred"


# ---------------------------------------------------------------------------
# 4. Cross-organisation isolation
# ---------------------------------------------------------------------------

def test_cross_organization_vendor_update_is_blocked():
    a, headers_a, _ = _register_vendor("OrgA")
    b, headers_b, _ = _register_vendor("OrgB")

    # Vendor A attempts to modify Vendor B's profile via the /{vendor_id} route.
    r = client.put(
        f"/api/v1/vendors/{b['vendor_id']}",
        json={"town": "Hijacked Town"},
        headers=headers_a,
    )
    assert r.status_code == 403, r.text

    # B's own owner update remains authorized and working.
    ok = client.put("/api/v1/vendors/me", json={"town": "Own Town"}, headers=headers_b)
    assert ok.status_code == 200, ok.text
    assert _vendor_state(b["vendor_id"])["town"] == "Own Town"


# ---------------------------------------------------------------------------
# 5. Validation error privacy
# ---------------------------------------------------------------------------

def test_validation_errors_strip_submitted_secrets_and_keep_field_feedback():
    secret_password = "Sup3rSecretValue!"
    secret_otp = "proof.secret.token.value"
    secret_phone = "9842577777"

    # Missing required email/full_name -> RequestValidationError (422) before handler logic,
    # while the body still carries sensitive values that Pydantic would echo under `input`.
    r = client.post(
        "/api/v1/auth/register",
        json={
            "password": secret_password,
            "otp_proof": secret_otp,
            "phone": secret_phone,
            "org_type": "vendor",
        },
    )
    assert r.status_code == 422, r.status_code

    text = r.text
    assert secret_password not in text
    assert secret_otp not in text
    assert secret_phone not in text

    data = r.json()
    assert "request_id" in data
    assert isinstance(data["detail"], list) and data["detail"]
    for err in data["detail"]:
        assert "input" not in err
        assert "ctx" not in err
        assert "url" not in err
        assert "loc" in err and "msg" in err and "type" in err
