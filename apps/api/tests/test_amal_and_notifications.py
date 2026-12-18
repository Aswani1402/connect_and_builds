import os
import sys

# Ensure project root is in sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

import pytest
from fastapi.testclient import TestClient
from apps.api.src.main import app

client = TestClient(app)

import uuid
from apps.api.tests.security_test_helpers import whatsapp_webhook_headers

def test_amal_indent_intake_and_idempotency():
    test_id = f"AMAL-IND-{uuid.uuid4().hex[:8]}"
    payload = {
        "external_indent_id": test_id,
        "project_code": "PRJ-NGL-001",
        "title": "Amal ERP Intake: Phase 1 Masonry Blocks",
        "site_address": "Plot 14, Asaripallam Road, Vadasery, Nagercoil",
        "delivery_date": "2026-12-20",
        "items": [
            {
                "material_name": "Solid Concrete Blocks 8x8x16",
                "category_hint": "Bricks, blocks and masonry",
                "quantity": 2500,
                "unit": "Numbers",
                "spec": "High compressive strength 5.0 N/mm2"
            }
        ]
    }

    import hmac
    import hashlib
    import time
    import json
    from packages.db.session import SessionLocal
    from packages.db.models.integrations import IntegrationCredential

    # Step A: Verify that the revoked key is rejected (HTTP 401: Integration key is deactivated)
    amal_ts = int(time.time())
    revoked_headers = {
        "X-Amal-Key-Id": "amal_client_kbuild_01",
        "X-Amal-Timestamp": str(amal_ts),
        "X-Amal-Signature": "dummy_signature_for_revoked_key",
        "Content-Type": "application/json"
    }
    raw_payload_bytes = json.dumps(payload).encode("utf-8")
    resp_revoked = client.post("/api/v1/amal/webhook/indent", content=raw_payload_bytes, headers=revoked_headers)
    assert resp_revoked.status_code == 401
    assert "deactivated" in resp_revoked.json()["detail"].lower()

    # Step B: Securely retrieve the rotated active credential dynamically from DB (zero hardcoded secrets)
    db = SessionLocal()
    active_cred = db.query(IntegrationCredential).filter(
        IntegrationCredential.org_id == "org_bld_001",
        IntegrationCredential.is_active == True
    ).first()
    assert active_cred is not None, "Active integration credential not found"
    amal_key = active_cred.client_id
    amal_secret = active_cred.secret_key
    db.close()

    amal_sig = hmac.new(amal_secret.encode("utf-8"), f"{amal_ts}.".encode("utf-8") + raw_payload_bytes, hashlib.sha256).hexdigest()
    amal_headers = {
        "X-Amal-Key-Id": amal_key,
        "X-Amal-Timestamp": str(amal_ts),
        "X-Amal-Signature": amal_sig,
        "Content-Type": "application/json"
    }

    # First ingestion
    resp1 = client.post("/api/v1/amal/webhook/indent", content=raw_payload_bytes, headers=amal_headers)
    assert resp1.status_code == 200
    data1 = resp1.json()
    assert data1["status"] == "success"
    req_id = data1["requirement_id"]

    # Second duplicate ingestion (idempotency check)
    resp2 = client.post("/api/v1/amal/webhook/indent", content=raw_payload_bytes, headers=amal_headers)
    assert resp2.status_code == 200
    data2 = resp2.json()
    assert data2["status"] == "already_processed"
    assert data2["requirement_id"] == req_id

    # Unauthenticated poll must be rejected
    unauth_status_resp = client.get(f"/api/v1/amal/status/{test_id}")
    assert unauth_status_resp.status_code == 401

    # Poll status from Amal perspective using authorized key ID
    status_resp = client.get(f"/api/v1/amal/status/{test_id}", headers={"X-Amal-Key-Id": amal_key})
    assert status_resp.status_code == 200
    assert status_resp.json()["sync_status"] == "processed"

def test_whatsapp_opt_out_compliance():
    from packages.db.session import SessionLocal
    from packages.db.models import Vendor
    db = SessionLocal()
    v = db.query(Vendor).filter(Vendor.phone.contains("9629628252")).first()
    if not v:
        from packages.db.models import Organization
        org = db.query(Organization).first()
        v = Vendor(
            id="vnd_optout_test",
            org_id=org.id,
            name="Optout Test Vendor",
            phone="9629628252",
            town="Nagercoil",
            pincode="629001",
            whatsapp_opt_in=True
        )
        db.add(v)
        db.commit()
    db.close()

    # Send opt-out webhook for phone 9629628252
    webhook_payload = {
        "event_type": "opt_out",
        "from_phone": "9629628252",
        "text": "STOP"
    }
    import json as _json
    raw_webhook = _json.dumps(webhook_payload).encode("utf-8")
    resp = client.post("/api/v1/notifications/whatsapp/webhook", content=raw_webhook, headers=whatsapp_webhook_headers(raw_webhook))
    assert resp.status_code == 200
    assert resp.json()["status"] == "success"
