import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

import pytest
from fastapi.testclient import TestClient
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload, _fresh_registration_otp_proof

client = TestClient(app)

def test_password_security_and_invalid_login():
    # Attempt login with wrong password
    resp = client.post("/api/v1/auth/login", data={"username": "buyer@kbuilders.in", "password": "WrongPassword123"})
    assert resp.status_code == 401
    assert "Incorrect email or password" in resp.json()["detail"]

def test_user_registration_and_duplicate_prevention():
    import uuid
    unique_email = f"contractor_{uuid.uuid4().hex[:6]}@capeinfra.com"
    payload = {
        "email": unique_email,
        "password": "SecurePassword@2026",
        "full_name": "T. Rajan (Cape Infra)",
        "phone": "9842100000",
        "org_name": "Cape Infrastructure Pvt Ltd",
        "org_type": "builder",
        "role": "buyer"
    }
    # 1. First registration
    resp1 = client.post("/api/v1/auth/register", json=registration_payload(payload))
    assert resp1.status_code == 200
    assert resp1.json()["email"] == unique_email
    assert "access_token" in resp1.json()

    # 2. Duplicate registration attempt with same email must fail
    resp2 = client.post("/api/v1/auth/register", json=registration_payload(payload))
    assert resp2.status_code == 400
    detail = resp2.json()["detail"].lower()
    assert "already registered" not in detail
    assert "unable to complete registration" in detail

def test_cross_tenant_access_isolation():
    """
    Tenant Isolation Test:
    User A (Org A) must never access or view projects/requirements belonging to Org B.
    """
    import uuid
    # Register Tenant A
    org_a_email = f"buyer_a_{uuid.uuid4().hex[:6]}@orga.com"
    res_a = client.post("/api/v1/auth/register", json=registration_payload({
        "email": org_a_email,
        "password": "Pass@OrgA2026",
        "full_name": "Tenant A Buyer",
        "org_name": f"Org A Construction {uuid.uuid4().hex[:4]}",
        "org_type": "builder",
        "role": "buyer"
    })).json()
    token_a = res_a["access_token"]
    headers_a = {"Authorization": f"Bearer {token_a}"}

    # Register Tenant B
    org_b_email = f"buyer_b_{uuid.uuid4().hex[:6]}@orgb.com"
    res_b = client.post("/api/v1/auth/register", json=registration_payload({
        "email": org_b_email,
        "password": "Pass@OrgB2026",
        "full_name": "Tenant B Buyer",
        "org_name": f"Org B Construction {uuid.uuid4().hex[:4]}",
        "org_type": "builder",
        "role": "buyer"
    })).json()
    token_b = res_b["access_token"]
    headers_b = {"Authorization": f"Bearer {token_b}"}

    # Tenant A creates a private project
    proj_code = f"PRJ-A-{uuid.uuid4().hex[:4]}"
    proj_a = client.post("/api/v1/projects", json={
        "name": "Org A Private Villa Project",
        "project_code": proj_code,
        "site_address": "Beach Road, Kanyakumari",
        "town": "Kanyakumari",
        "budget_paise": 150000000
    }, headers=headers_a).json()
    proj_a_id = proj_a["id"]

    # Tenant B lists projects -> Project A MUST NOT appear
    proj_list_b = client.get("/api/v1/projects", headers=headers_b).json()
    b_project_ids = [p["id"] for p in proj_list_b]
    assert proj_a_id not in b_project_ids

    # Tenant B directly queries Project A by ID -> MUST return 404
    direct_query = client.get(f"/api/v1/projects/{proj_a_id}", headers=headers_b)
    assert direct_query.status_code == 404

def test_forged_and_invalid_token_rejected():
    invalid_headers = {"Authorization": "Bearer forged_jwt_token_with_invalid_signature"}
    resp = client.get("/api/v1/projects", headers=invalid_headers)
    assert resp.status_code == 401

def test_admin_registration_forbidden():
    """
    Admin accounts cannot be registered publicly via the API.
    Must return 403 Forbidden.
    """
    import uuid
    admin_email = f"rogue_admin_{uuid.uuid4().hex[:6]}@example.com"
    payload = {
        "email": admin_email,
        "password": "AdminPassword@2026",
        "full_name": "Rogue Admin",
        "org_type": "admin",
        "role": "admin"
    }
    resp = client.post("/api/v1/auth/register", json=registration_payload(payload))
    assert resp.status_code == 403
    assert "Public admin registration is not permitted" in resp.json()["detail"]

def test_registration_without_phone_or_org_name():
    """
    Registration now requires a verified mobile number; org_name remains optional.
    """
    import uuid
    builder_email = f"builder_{uuid.uuid4().hex[:6]}@example.com"
    base_payload = {
        "email": builder_email,
        "password": "BuilderPassword@2026",
        "full_name": "Muthu Kumar",
        "org_type": "builder",
    }
    no_phone = client.post("/api/v1/auth/register", json=base_payload)
    assert no_phone.status_code == 400
    assert "verified mobile number" in no_phone.json()["detail"].lower()

    payload = dict(base_payload)
    payload["phone"] = "9842100011"
    payload["otp_proof"] = _fresh_registration_otp_proof(payload["phone"])
    resp = client.post("/api/v1/auth/register", json=payload)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["email"] == builder_email
    assert data["role"] == "buyer"
    assert "Muthu Kumar's Builder Group" in data["org_name"]
    assert "access_token" in data
