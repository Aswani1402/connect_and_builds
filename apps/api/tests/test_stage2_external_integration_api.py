"""Stage 2 — External Integration Management & Inbound Purchase API tests.

Covers, against the disposable alembic-migrated SQLite DB from conftest:
  * builder integration + API-key creation and safe metadata
  * credential regeneration (rotate) and revocation
  * bearer authentication failures (missing / unknown key)
  * inbound payload validation / size limits
  * valid inbound purchase requirement -> Requirement + RFQ + signed public link,
    with original payload / brand / external identifiers preserved
  * ambiguous material matching is flagged and never silently auto-resolved
  * idempotency-key replay and duplicate external-request prevention
  * cross-organization isolation

Outbound webhook HTTP is stubbed so these tests never make a real network call.
"""
import hashlib
import re
import uuid
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.src.core.security import verify_vendor_invite_token
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import (
    AmalSyncLog,
    Category,
    InboundIdempotencyRecord,
    IntegrationCredential,
    Material,
    Requirement,
    RequirementLineItem,
    RFQ,
    Subcategory,
)

client = TestClient(app)
API = "/api/v1"
BUYER_EMAIL = "buyer@kbuilders.in"
BUYER_PASSWORD = "Buyer@Kbuild2026"


@pytest.fixture(autouse=True)
def _stub_outbound_webhooks(monkeypatch):
    """Never perform real outbound HTTP during Stage 2 tests."""

    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)
    yield


def _suf() -> str:
    return uuid.uuid4().hex[:8]


def _login(email: str = BUYER_EMAIL, password: str = BUYER_PASSWORD) -> dict:
    resp = client.post(f"{API}/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _create_api_key(jwt_headers: dict, label: str | None = None):
    resp = client.post(
        f"{API}/integrations/api-keys",
        json={"label": label or f"Stage2 Key {_suf()}"},
        headers=jwt_headers,
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    return data["api_key"], data["id"], data.get("key_prefix")


def _buyer_key():
    return _create_api_key(_login())


def _post_requirement(raw_key: str, body: dict, idem_key: str):
    headers = {"Authorization": f"Bearer {raw_key}", "Idempotency-Key": idem_key}
    return client.post(f"{API}/integrations/requirements", json=body, headers=headers)


def _inbound_body(builder_ref: str, material_name: str) -> dict:
    return {
        "builder_reference": builder_ref,
        "delivery_location": "Stage 2 Test Site, Asaripallam Road, Nagercoil",
        "required_by": "2027-03-15",
        "title": f"Stage2 Requirement {builder_ref}",
        "items": [{"material": material_name, "quantity": 10, "unit": "Bags"}],
    }


def _make_named_material(db, name: str, code: str, unit: str = "Bags") -> Material:
    suf = _suf()
    cat = Category(name=f"Stage2 Cat {suf}", slug=f"stage2-cat-{suf}-{uuid.uuid4().hex[:6]}")
    db.add(cat)
    db.flush()
    sub = Subcategory(
        category_id=cat.id,
        name=f"Stage2 Sub {suf}",
        slug=f"stage2-sub-{suf}-{uuid.uuid4().hex[:6]}",
    )
    db.add(sub)
    db.flush()
    mat = Material(
        category_id=cat.id,
        subcategory_id=sub.id,
        name=name,
        material_code=code,
        unit=unit,
        is_active=True,
    )
    db.add(mat)
    db.commit()
    db.refresh(mat)
    return mat


# ---------------------------------------------------------------------------
# 1. Integration + credential creation, safe metadata
# ---------------------------------------------------------------------------

def test_stage2_01_integration_creation_and_safe_metadata():
    headers = _login()
    cfg = client.get(f"{API}/integrations/config", headers=headers)
    assert cfg.status_code == 200, cfg.text
    data = cfg.json()
    assert data["integration"]["is_enabled"] is True
    assert data["integration"]["org_id"]

    for key in data.get("api_keys", []):
        assert "api_key" not in key
        assert "api_key_hash" not in key
        assert "secret_key" not in key

    raw, key_id, prefix = _create_api_key(headers, label=f"Stage2 Create {_suf()}")
    assert raw.startswith("nb_test_")
    assert prefix and raw.startswith(prefix)
    assert key_id

    ok = client.get(
        f"{API}/integrations/purchase-orders",
        headers={"Authorization": f"Bearer {raw}"},
    )
    assert ok.status_code == 200, ok.text


# ---------------------------------------------------------------------------
# 2. Credential regeneration + revocation
# ---------------------------------------------------------------------------

def test_stage2_02_regenerate_and_revoke_api_key():
    headers = _login()
    raw1, key_id, prefix1 = _create_api_key(headers, label=f"Stage2 Regen {_suf()}")
    auth1 = {"Authorization": f"Bearer {raw1}"}
    assert client.get(f"{API}/integrations/purchase-orders", headers=auth1).status_code == 200

    reg = client.post(f"{API}/integrations/api-keys/{key_id}/regenerate", headers=headers)
    assert reg.status_code == 200, reg.text
    rd = reg.json()
    raw2 = rd["api_key"]
    prefix2 = rd["key_prefix"]
    assert rd["regenerated"] is True
    assert raw2 and raw2 != raw1
    assert raw2.startswith("nb_test_")
    assert prefix2 == raw2[:16]
    assert "api_key_hash" not in rd
    assert "api_key_encrypted" not in rd
    assert "secret" not in rd

    # Old raw key is invalid immediately; new key works.
    assert client.get(f"{API}/integrations/purchase-orders", headers=auth1).status_code == 401
    assert client.get(
        f"{API}/integrations/purchase-orders",
        headers={"Authorization": f"Bearer {raw2}"},
    ).status_code == 200

    # Hash-only storage.
    db = SessionLocal()
    try:
        cred = db.query(IntegrationCredential).filter_by(id=key_id).first()
        assert cred is not None
        assert cred.api_key_hash == hashlib.sha256(raw2.strip().encode("utf-8")).hexdigest()
        assert cred.api_key_hash != raw2
        assert cred.key_prefix == prefix2
        assert cred.secret_key == "[bearer_hashed_only]"
        assert cred.api_key_encrypted is None
        assert cred.is_active is True
        assert cred.revoked_at is None
    finally:
        db.close()

    # Revoke -> key stops working.
    rev = client.post(f"{API}/integrations/api-keys/{key_id}/revoke", headers=headers)
    assert rev.status_code == 200, rev.text
    assert client.get(
        f"{API}/integrations/purchase-orders",
        headers={"Authorization": f"Bearer {raw2}"},
    ).status_code == 401

    # A revoked key cannot be resurrected via regeneration.
    assert client.post(
        f"{API}/integrations/api-keys/{key_id}/regenerate", headers=headers
    ).status_code == 409

    # Management metadata never leaks secrets.
    cfg = client.get(f"{API}/integrations/config", headers=headers).json()
    for key in cfg.get("api_keys", []):
        assert "api_key" not in key
        assert "api_key_hash" not in key
        assert "secret_key" not in key


# ---------------------------------------------------------------------------
# 3. Invalid authentication
# ---------------------------------------------------------------------------

def test_stage2_03_invalid_authentication_rejected():
    body = _inbound_body(f"ST2-AUTH-{_suf()}", "OPC 53 Grade Cement")

    no_auth = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Idempotency-Key": f"k-{_suf()}"},
    )
    assert no_auth.status_code == 401

    bad = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={
            "Authorization": "Bearer nb_test_unknownkey0000000000000000",
            "Idempotency-Key": f"k-{_suf()}",
        },
    )
    assert bad.status_code == 401


# ---------------------------------------------------------------------------
# 4. Invalid / oversized payload validation
# ---------------------------------------------------------------------------

def test_stage2_04_invalid_payload_rejected():
    raw, _, _ = _buyer_key()
    auth = {"Authorization": f"Bearer {raw}"}

    # Missing Idempotency-Key header.
    body = _inbound_body(f"ST2-INV-{_suf()}", "OPC 53 Grade Cement")
    assert client.post(f"{API}/integrations/requirements", json=body, headers=auth).status_code == 422

    # Empty items.
    empty = {**body, "builder_reference": f"ST2-INV2-{_suf()}", "items": []}
    assert _post_requirement(raw, empty, f"k-{_suf()}").status_code == 422

    # Zero quantity.
    bad_qty = _inbound_body(f"ST2-INV3-{_suf()}", "OPC 53 Grade Cement")
    bad_qty["items"] = [{"material": "OPC 53 Grade Cement", "quantity": 0, "unit": "Bags"}]
    assert _post_requirement(raw, bad_qty, f"k-{_suf()}").status_code == 422

    # Missing required delivery_location.
    no_loc = _inbound_body(f"ST2-INV4-{_suf()}", "OPC 53 Grade Cement")
    del no_loc["delivery_location"]
    assert _post_requirement(raw, no_loc, f"k-{_suf()}").status_code == 422


# ---------------------------------------------------------------------------
# 5. Valid inbound purchase request -> RFQ, public link, persistence, archive
# ---------------------------------------------------------------------------

def test_stage2_05_valid_inbound_creates_rfq_with_link_and_persists():
    raw, _, _ = _buyer_key()
    suf = _suf()
    mat_name = f"Stage2 Valid Cement {suf}"

    db = SessionLocal()
    try:
        mat = _make_named_material(db, mat_name, f"ST2-{suf}-1")
        mat_id = mat.id
    finally:
        db.close()

    builder_ref = f"ST2-PR-{suf}"
    body = _inbound_body(builder_ref, mat_name)
    body["items"] = [{
        "material": mat_name,
        "quantity": 120,
        "unit": "Bags",
        "brand": "Ramco Supergrade",
        "specifications": "Fresh batch",
    }]
    body["external_vendors"] = [{
        "vendor_ref": f"EXT-ST2-{suf}",
        "name": f"Stage2 External Supplier {suf}",
    }]
    idem = f"idem-st2-{suf}-01"

    resp = _post_requirement(raw, body, idem)
    assert resp.status_code == 200, resp.text
    d = resp.json()
    rfq_id = d["rfq_id"]
    req_id = d["requirement_id"]

    assert d["status"] == "rfq_created"
    assert d["revision"] == 1
    assert d["invited_vendors_count"] == 1
    assert d["builder_reference"] == builder_ref
    assert d["external_request_id"] == builder_ref
    assert d["nanjil_rfq_id"]
    assert d["public_link"], d
    short_path = urlparse(d["rfq_share_url"]).path
    assert re.fullmatch(r"/q/[A-Za-z0-9_-]{21}[AQgw]", short_path)
    assert urlparse(d["rfq_share_url"]).query == ""
    assert rfq_id in d["public_link"]
    assert len(d["quote_links"]) == 1
    ql = d["quote_links"][0]
    assert ql["vendor_source"] == "external"
    assert rfq_id in ql["signed_path"] and "t=" in ql["signed_path"]
    assert d["warnings"] == []
    assert d["items"][0]["brand"] == "Ramco Supergrade"
    assert d["items"][0]["match_status"] == "matched"
    assert d["items"][0]["material_id"] == mat_id

    token = parse_qs(urlparse(ql["signed_path"]).query)["t"][0]
    token_payload = verify_vendor_invite_token(token, expected_rfq_id=rfq_id)
    assert token_payload is not None and token_payload["rfq_id"] == rfq_id

    db = SessionLocal()
    try:
        rfq = db.query(RFQ).filter_by(id=rfq_id).first()
        assert rfq is not None and rfq.org_id and rfq.status == "open"
        assert rfq.rfq_number == d["nanjil_rfq_id"]
        assert rfq.share_code_hash == hashlib.sha256(short_path[3:].encode("ascii")).hexdigest()
        assert rfq.share_code_hash != short_path[3:]

        req = db.query(Requirement).filter_by(id=req_id).first()
        assert req is not None and req.external_id == builder_ref
        assert req.org_id == rfq.org_id and req.integration_id is not None

        rli = db.query(RequirementLineItem).filter_by(requirement_id=req_id).first()
        assert rli is not None
        assert int(rli.quantity) == 120 and rli.unit == "Bags"
        assert rli.material_id == mat_id and rli.material_name == mat_name
        assert rli.spec_notes == "Fresh batch"

        idem_rec = db.query(InboundIdempotencyRecord).filter_by(rfq_id=rfq_id).first()
        assert idem_rec is not None and idem_rec.idempotency_key == idem
        assert builder_ref in idem_rec.response_body
        assert "public_link" in idem_rec.response_body

        log = db.query(AmalSyncLog).filter_by(requirement_id=req_id).first()
        assert log is not None and log.status == "processed"
        assert log.external_indent_id == builder_ref
        assert "Ramco Supergrade" in log.request_payload
        assert builder_ref in log.request_payload and mat_name in log.request_payload
        assert "Ramco Supergrade" in log.response_payload
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 6. Ambiguous material match is flagged, never silently invented
# ---------------------------------------------------------------------------

def test_stage2_06_ambiguous_material_flagged_not_invented():
    raw, _, _ = _buyer_key()
    suf = _suf()
    amb_name = f"Ambiguous Stage2 Cement {suf}"

    db = SessionLocal()
    try:
        cat = Category(name=f"Amb Cat {suf}", slug=f"amb-cat-{suf}-{uuid.uuid4().hex[:6]}")
        db.add(cat)
        db.flush()
        sub = Subcategory(
            category_id=cat.id,
            name=f"Amb Sub {suf}",
            slug=f"amb-sub-{suf}-{uuid.uuid4().hex[:6]}",
        )
        db.add(sub)
        db.flush()
        m1 = Material(category_id=cat.id, subcategory_id=sub.id, name=amb_name,
                     material_code=f"AMB-{suf}-1", unit="Bags", is_active=True)
        m2 = Material(category_id=cat.id, subcategory_id=sub.id, name=amb_name,
                     material_code=f"AMB-{suf}-2", unit="Bags", is_active=True)
        db.add_all([m1, m2])
        db.commit()
        candidate_ids = {m1.id, m2.id}
    finally:
        db.close()

    builder_ref = f"ST2-AMB-{suf}"
    body = _inbound_body(builder_ref, amb_name)
    body["items"] = [{
        "material": amb_name,
        "quantity": 7,
        "unit": "Bags",
        "brand": "Requested Brand X",
        "specifications": "ambiguous spec",
    }]

    resp = _post_requirement(raw, body, f"idem-amb-{suf}")
    assert resp.status_code == 200, resp.text
    d = resp.json()

    assert d["warnings"], "expected an ambiguity warning"
    item = d["items"][0]
    assert item["ambiguous"] is True
    assert item["match_status"] == "ambiguous"
    assert item["material_id"] is None
    assert item["brand"] == "Requested Brand X"
    assert {c["id"] for c in item["candidates"]} == candidate_ids

    req_id = d["requirement_id"]
    db = SessionLocal()
    try:
        rli = db.query(RequirementLineItem).filter_by(requirement_id=req_id).first()
        assert rli is not None
        assert rli.material_id is None
        assert rli.material_name == amb_name
        assert int(rli.quantity) == 7 and rli.unit == "Bags"
        assert rli.spec_notes == "ambiguous spec"

        log = db.query(AmalSyncLog).filter_by(requirement_id=req_id).first()
        assert log is not None
        assert "Requested Brand X" in log.request_payload and amb_name in log.request_payload
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 7. Idempotency replay + duplicate external request prevention
# ---------------------------------------------------------------------------

def test_stage2_07_idempotency_replay_and_duplicate_external_prevention():
    raw, _, _ = _buyer_key()
    suf = _suf()
    builder_ref = f"ST2-IDEM-{suf}"
    body = _inbound_body(builder_ref, "OPC 53 Grade Cement")
    idem = f"idem-idem-{suf}"
    headers = {"Authorization": f"Bearer {raw}", "Idempotency-Key": idem}

    r1 = client.post(f"{API}/integrations/requirements", json=body, headers=headers)
    assert r1.status_code == 200, r1.text
    rfq_id = r1.json()["rfq_id"]

    # Same idempotency key + same payload -> replay, same RFQ.
    r2 = client.post(f"{API}/integrations/requirements", json=body, headers=headers)
    assert r2.status_code == 200, r2.text
    d2 = r2.json()
    assert d2["rfq_id"] == rfq_id
    assert d2.get("duplicate") is True

    # Same external builder_reference but a different idempotency key -> 409, no new RFQ.
    other_headers = {
        "Authorization": f"Bearer {raw}",
        "Idempotency-Key": f"idem-idem-{suf}-different",
    }
    r3 = client.post(f"{API}/integrations/requirements", json=body, headers=other_headers)
    assert r3.status_code == 409, r3.text
    assert r3.json().get("duplicate") is True

    db = SessionLocal()
    try:
        reqs = db.query(Requirement).filter_by(external_id=builder_ref).all()
        assert len(reqs) == 1
        assert db.query(RFQ).filter_by(requirement_id=reqs[0].id).count() == 1
        assert db.query(InboundIdempotencyRecord).filter_by(external_ref=builder_ref).count() == 1
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 8. Cross-organization isolation
# ---------------------------------------------------------------------------

def test_stage2_08_cross_organization_access_isolated():
    raw_a, _, _ = _buyer_key()
    suf = _suf()
    builder_ref = f"ST2-ORG-{suf}"
    body = _inbound_body(builder_ref, "OPC 53 Grade Cement")

    created = _post_requirement(raw_a, body, f"idem-org-{suf}")
    assert created.status_code == 200, created.text
    cd = created.json()
    rfq_id = cd["rfq_id"]
    req_id = cd["requirement_id"]

    # Control: the owning org A key can read its own RFQ.
    got_a = client.get(
        f"{API}/integrations/rfqs/{rfq_id}",
        headers={"Authorization": f"Bearer {raw_a}"},
    )
    assert got_a.status_code == 200, got_a.text

    # Register a separate builder organization (org B) and mint its own API key.
    email_b = f"stage2_b_{suf}@builder.test"
    reg = client.post(f"{API}/auth/register", json=registration_payload({
        "email": email_b,
        "password": "BuilderPass@2026",
        "full_name": "Stage2 Org B Owner",
        "org_name": f"Stage2 Org B {suf}",
        "org_type": "builder",
        "role": "buyer",
    }))
    assert reg.status_code == 200, reg.text

    login_b = client.post(
        f"{API}/auth/login",
        data={"username": email_b, "password": "BuilderPass@2026"},
    )
    assert login_b.status_code == 200, login_b.text
    token_b = login_b.json()["access_token"]

    key_b = client.post(
        f"{API}/integrations/api-keys",
        json={"label": f"OrgB Key {suf}"},
        headers={"Authorization": f"Bearer {token_b}"},
    )
    assert key_b.status_code == 200, key_b.text
    raw_b = key_b.json()["api_key"]

    # Org B's valid key must not read org A's RFQ or requirement (404, never 200).
    got_b_rfq = client.get(
        f"{API}/integrations/rfqs/{rfq_id}",
        headers={"Authorization": f"Bearer {raw_b}"},
    )
    assert got_b_rfq.status_code in (403, 404)
    assert got_b_rfq.status_code != 200

    got_b_req = client.get(
        f"{API}/integrations/requirements/{req_id}",
        headers={"Authorization": f"Bearer {raw_b}"},
    )
    assert got_b_req.status_code in (403, 404)

    # Org B key is valid within its own org (org-scoped list returns 200).
    assert client.get(
        f"{API}/integrations/purchase-orders",
        headers={"Authorization": f"Bearer {raw_b}"},
    ).status_code == 200


def test_stage2_09_payload_size_guard_measures_actual_bytes_without_content_length():
    import asyncio

    from fastapi import HTTPException
    from starlette.requests import Request

    from apps.api.src.modules.integrations import (
        MAX_INBOUND_PAYLOAD_BYTES,
        _enforce_inbound_payload_limit,
    )

    def make_request(body: bytes, content_length=None) -> Request:
        headers = []
        if content_length is not None:
            headers.append((b"content-length", str(content_length).encode("ascii")))
        state = {"sent": False}

        async def receive():
            if state["sent"]:
                return {"type": "http.request", "body": b"", "more_body": False}
            state["sent"] = True
            return {"type": "http.request", "body": body, "more_body": False}

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/integrations/requirements",
            "headers": headers,
        }
        return Request(scope, receive)

    async def run_guard(req: Request):
        return await _enforce_inbound_payload_limit(req)

    # Missing Content-Length (chunked / HTTP-2 style) but oversized actual bytes:
    # the body is read and measured, so it is still rejected with 413.
    big_body = b"x" * (MAX_INBOUND_PAYLOAD_BYTES + 10)
    req_no_cl = make_request(big_body, content_length=None)
    with pytest.raises(HTTPException) as exc_no_cl:
        asyncio.run(run_guard(req_no_cl))
    assert exc_no_cl.value.status_code == 413

    # Declared oversized Content-Length is rejected on the fast path before body read.
    req_declared = make_request(b"", content_length=MAX_INBOUND_PAYLOAD_BYTES + 1)
    with pytest.raises(HTTPException) as exc_decl:
        asyncio.run(run_guard(req_declared))
    assert exc_decl.value.status_code == 413

    # Small body with no Content-Length is allowed (no false positive from actual-byte read).
    small_req = make_request(b'{"builder_reference": "x"}', content_length=None)
    assert asyncio.run(run_guard(small_req)) is True
