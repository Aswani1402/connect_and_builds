import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

import pytest
from fastapi.testclient import TestClient
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _register_vendor(name: str, phone: str, town: str = "Nagercoil"):
    email = f"vnd_{uuid.uuid4().hex[:8]}@example.com"
    resp = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": email,
            "password": "VendorPass@2026",
            "full_name": f"{name} Owner",
            "phone": phone,
            "business_name": name,
            "town": town,
            "pincode": "629001",
            "address": f"12 Main Road, {town}",
            "whatsapp_opt_in": True,
            "org_type": "vendor",
        }),
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_vendor_contact_masking_across_all_endpoints():
    """
    Vendor Privacy Invariant:
    Unverified legacy vendors must have phone numbers masked across all public endpoints.
    Only when a vendor profile is claimed and approved by an admin does the verified phone unmask.
    """
    # 1. Check directory list endpoint
    list_resp = client.get("/api/v1/vendors?limit=20").json()
    for v in list_resp["items"]:
        if not v["is_verified"]:
            assert "******" in v["phone"], f"Unverified vendor {v['name']} has unmasked phone!"

    # 2. Check vendor detail endpoint for unverified vendor
    unverified_v = next(v for v in list_resp["items"] if not v["is_verified"])
    detail_resp = client.get(f"/api/v1/vendors/{unverified_v['id']}").json()
    assert detail_resp["is_verified"] is False
    assert "******" in detail_resp["phone"]


def test_vendor_registration_me_and_duplicate_prevention():
    """
    Batch 1: Vendor registration creates a Vendor + pending VendorVerification (never auto-verified),
    /vendors/me exposes unmasked own profile and rejects cross-org or builder access,
    and duplicate vendor registration is blocked.
    """
    reg = _register_vendor("Kanyakumari Granite Co", "9842177661", "Marthandam")
    assert reg["vendor_id"] is not None
    v_headers = {"Authorization": f"Bearer {reg['access_token']}"}

    # Public directory hides unapproved self-registered vendor until admin approval (404)
    pub = client.get(f"/api/v1/vendors/{reg['vendor_id']}")
    assert pub.status_code == 404

    # /vendors/me returns unmasked own profile and allows owner update
    me = client.get("/api/v1/vendors/me", headers=v_headers)
    assert me.status_code == 200
    assert me.json()["id"] == reg["vendor_id"]
    assert me.json()["phone"] in {"9842177661", "+919842177661"}

    upd = client.put(
        "/api/v1/vendors/me",
        json={"town": "Thuckalay", "products_summary": "Granite aggregates & jelly"},
        headers=v_headers,
    )
    assert upd.status_code == 200
    assert upd.json()["vendor"]["town"] == "Thuckalay"

    # /vendors/me/quotes works cleanly
    my_quotes = client.get("/api/v1/vendors/me/quotes", headers=v_headers)
    assert my_quotes.status_code == 200
    assert isinstance(my_quotes.json(), list)

    # Duplicate business_name + phone vendor registration rejected with 409
    dup = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"dup_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": "Duplicate Caller",
            "phone": "9842177661",
            "business_name": "Kanyakumari Granite Co",
            "org_type": "vendor",
        }),
    )
    assert dup.status_code == 409

    # Builder cannot call /vendors/me or mutate vendor profile
    buyer_login = client.post(
        "/api/v1/auth/login",
        data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"},
    ).json()
    b_headers = {"Authorization": f"Bearer {buyer_login['access_token']}"}
    assert client.get("/api/v1/vendors/me", headers=b_headers).status_code == 403
    assert client.put(
        f"/api/v1/vendors/{reg['vendor_id']}",
        json={"name": "Hijacked Name"},
        headers=b_headers,
    ).status_code == 403


def test_vendor_claim_security_and_admin_verification_workflow():
    """
    Batch 1 Security & Lifecycle:
    - Unauthenticated claim returns 401.
    - Builder account claim returns 403.
    - Authenticated vendor account without existing vendor claims unclaimed directory listing atomically;
      duplicate claim / second vendor claim / cross-tenant claim all return 403 or 409.
    - Non-admin cannot access /admin/verifications or review claims (403).
    - Admin rejects (requires reason) and approves, recording reviewer, timestamp, and reason.
    """
    vendor_id = "vnd_0005"

    # 0. Claiming an already-verified vendor (vnd_0010) must be blocked (409 or 403)
    # (verified vendors cannot be re-claimed/downgraded)
    dup_reg = _register_vendor("Tmp Verified Check", "9842188099")
    # Pick a clean claimant after testing vnd_0010 below
    # 1. Unauthenticated claim blocked (401)
    unauth_claim = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={"contact_person": "Anon", "phone": "9842100000", "whatsapp_opt_in": True},
    )
    assert unauth_claim.status_code == 401

    # 2. Builder claim blocked (403)
    buyer_login = client.post(
        "/api/v1/auth/login",
        data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"},
    ).json()
    buyer_headers = {"Authorization": f"Bearer {buyer_login['access_token']}"}
    buyer_claim = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={"contact_person": "Builder User", "phone": "9842100000", "whatsapp_opt_in": True},
        headers=buyer_headers,
    )
    assert buyer_claim.status_code == 403

    # 3. Registered vendor already owning a Vendor record cannot claim a second vendor (409)
    reg1 = _register_vendor("First Owned Supply", "9842188001")
    h1 = {"Authorization": f"Bearer {reg1['access_token']}"}
    second_claim = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={"contact_person": "Multi Claim", "phone": "9842188001", "whatsapp_opt_in": True},
        headers=h1,
    )
    assert second_claim.status_code == 409

    # Create a vendor org user without a pre-attached vendor row (legacy/claim flow) to claim vnd_0005
    from packages.db.session import SessionLocal
    from packages.db.models import Organization, User
    from apps.api.src.core.security import hash_password

    db = SessionLocal()
    try:
        claim_org_id = f"org_clm_{uuid.uuid4().hex[:6]}"
        claim_usr_id = f"usr_clm_{uuid.uuid4().hex[:6]}"
        claim_email = f"claimer_{uuid.uuid4().hex[:6]}@example.com"
        db.add(Organization(id=claim_org_id, name="Claimant Org", slug=claim_org_id, org_type="vendor"))
        db.add(
            User(
                id=claim_usr_id,
                org_id=claim_org_id,
                email=claim_email,
                hashed_password=hash_password("ClaimPass@2026"),
                full_name="K. Murugan (Managing Partner)",
                role="vendor_admin",
                is_active=True,
                is_verified=False,
            )
        )
        db.commit()
    finally:
        db.close()

    claimant_login = client.post(
        "/api/v1/auth/login",
        data={"username": claim_email, "password": "ClaimPass@2026"},
    ).json()
    claimant_headers = {"Authorization": f"Bearer {claimant_login['access_token']}"}

    # Before claim, /vendors/me does NOT lazily create a stub row (404)
    assert client.get("/api/v1/vendors/me", headers=claimant_headers).status_code == 404

    # Attempting to claim already-verified vnd_0010 is blocked (409)
    verified_claim = client.post(
        "/api/v1/vendors/vnd_0010/claim",
        json={"contact_person": "Steal Verified", "phone": "9842199887", "whatsapp_opt_in": True},
        headers=claimant_headers,
    )
    assert verified_claim.status_code == 409

    # 4. Authenticated claim succeeds atomically on unclaimed unverified vendor vnd_0005
    claim_resp = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={
            "contact_person": "K. Murugan (Managing Partner)",
            "phone": "9842199887",
            "whatsapp_opt_in": True,
        },
        headers=claimant_headers,
    )
    assert claim_resp.status_code == 200, claim_resp.text
    assert claim_resp.json()["verification_status"] == "pending"
    assert claim_resp.json()["org_id"] == claim_org_id
    claim_verif_id = claim_resp.json()["verification_id"]

    # Duplicate claim by same org or another org blocked (409 / 403)
    dup_claim = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={"contact_person": "Dup", "phone": "9842199887", "whatsapp_opt_in": True},
        headers=claimant_headers,
    )
    assert dup_claim.status_code == 409

    other_claim = client.post(
        f"/api/v1/vendors/{vendor_id}/claim",
        json={"contact_person": "Hijack", "phone": "9842188001", "whatsapp_opt_in": True},
        headers=h1,
    )
    assert other_claim.status_code == 403

    # 5. Non-admin cannot submit doc for another org's vendor or access admin verifications
    assert client.post(
        f"/api/v1/vendors/{vendor_id}/verification",
        json={"document_type": "gst_cert", "document_url": "https://example.com/a.pdf"},
        headers=h1,
    ).status_code == 403
    assert client.get("/api/v1/admin/verifications", headers=claimant_headers).status_code == 403

    # Owning vendor submits GST doc
    doc_resp = client.post(
        f"/api/v1/vendors/{vendor_id}/verification",
        json={
            "document_type": "gst_cert",
            "document_url": "https://docs.nanjilbuilds.in/verif/gst_33AAACK1234F1Z5.pdf",
            "notes": "GST certificate uploaded",
        },
        headers=claimant_headers,
    )
    assert doc_resp.status_code == 200
    doc_verif_id = doc_resp.json()["verification_id"]

    # 6. Admin verification queue & review workflow (non-admin blocked, reject requires reason, approve verifies)
    admin_login = client.post(
        "/api/v1/auth/login",
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    ).json()
    admin_headers = {"Authorization": f"Bearer {admin_login['access_token']}"}

    assert client.post(
        f"/api/v1/admin/verifications/{doc_verif_id}/review",
        json={"decision": "approve"},
        headers=claimant_headers,
    ).status_code == 403

    queue = client.get("/api/v1/admin/verifications?status=pending", headers=admin_headers).json()
    queue_ids = [item["id"] for item in queue]
    assert claim_verif_id in queue_ids
    assert doc_verif_id in queue_ids

    # Reject without reason -> 400
    bad_reject = client.post(
        f"/api/v1/admin/verifications/{claim_verif_id}/review",
        json={"decision": "reject"},
        headers=admin_headers,
    )
    assert bad_reject.status_code == 400

    # Reject with reason -> records reviewer, timestamp, and reason
    good_reject = client.post(
        f"/api/v1/admin/verifications/{claim_verif_id}/review",
        json={"decision": "reject", "reason": "Missing GST scan on initial claim"},
        headers=admin_headers,
    )
    assert good_reject.status_code == 200
    assert good_reject.json()["new_status"] == "rejected"
    assert good_reject.json()["rejection_reason"] == "Missing GST scan on initial claim"
    assert good_reject.json()["reviewed_at"] is not None

    # Approve GST doc verification
    approve_resp = client.post(
        f"/api/v1/admin/verifications/{doc_verif_id}/review",
        json={"decision": "approve", "notes": "GST credentials valid. Kanyakumari trade license confirmed."},
        headers=admin_headers,
    )
    assert approve_resp.status_code == 200
    assert approve_resp.json()["new_status"] == "approved"
    assert approve_resp.json()["reviewed_by"] is not None
    assert approve_resp.json()["reviewed_at"] is not None

    # Approved filter confirms approved record is listed
    approved_q = client.get("/api/v1/admin/verifications?status=approved", headers=admin_headers).json()
    assert any(item["id"] == doc_verif_id and item["status"] == "approved" for item in approved_q)

    # Verify vendor is now verified publicly, but its phone is STILL masked and internal fields are hidden.
    v_detail = client.get(f"/api/v1/vendors/{vendor_id}").json()
    assert v_detail["is_verified"] is True
    assert "verification_status" not in v_detail
    assert "whatsapp_opt_in" not in v_detail
    assert "trust_level" not in v_detail
    assert "org_id" not in v_detail
    assert "claimed_by_user_id" not in v_detail
    assert "claimed_at" not in v_detail
    assert "latest_verification" not in v_detail
    assert "source_url" not in v_detail
    assert "lead_origin" not in v_detail
    assert "duplicate_review_status" not in v_detail
    assert v_detail["phone"] == "9842******"

    # Full contact disclosure requires an authenticated builder enquiry (audited, rate-limited).
    enq = client.post(
        f"/api/v1/vendors/{vendor_id}/enquiry",
        json={"notes": "Need a quote for cement supply"},
        headers=buyer_headers,
    )
    assert enq.status_code == 200, enq.text
    assert enq.json()["vendor"]["phone"] == "9842199887"
    assert enq.json()["enquiry_id"]
