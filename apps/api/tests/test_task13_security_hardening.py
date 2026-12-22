import base64
import hashlib
import hmac
import secrets
import sys
import os
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core.config import settings
from apps.api.src.modules import auth as auth_module
from apps.api.src.core import webhooks as wh
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _login(username: str, password: str):
    return client.post("/api/v1/auth/login", data={"username": username, "password": password})


def _admin_headers():
    res = _login("admin@nanjilbuilds.in", "Admin@Nanjil2026")
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def _register_builder(suffix: str):
    res = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"sec_{suffix}@example.com",
            "password": "BuilderPass!2026",
            "full_name": "Security Builder",
            "org_type": "builder",
            "org_name": f"Security Builders {suffix}",
        }),
    )
    assert res.status_code == 200, res.text
    return res.json()


def test_hardcoded_admin_shortcut_removed():
    # The legacy universal shortcut must not authenticate.
    assert _login("admin", "admin").status_code == 401
    assert _login("admin@nanjilbuilds.in", "admin").status_code == 401
    # A legitimately provisioned administrator still works.
    ok = _login("admin@nanjilbuilds.in", "Admin@Nanjil2026")
    assert ok.status_code == 200
    assert ok.json()["role"] == "admin"


def test_admin_routes_require_authentication_and_role():
    assert client.get("/api/v1/admin/overview").status_code == 401

    buyer = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    assert buyer.status_code == 200
    buyer_h = {"Authorization": f"Bearer {buyer.json()['access_token']}"}
    assert client.get("/api/v1/admin/overview", headers=buyer_h).status_code == 403

    vendor = _login("vendor@aonebricks.com", "Vendor@AOne2026")
    assert vendor.status_code == 200
    vendor_h = {"Authorization": f"Bearer {vendor.json()['access_token']}"}
    assert client.get("/api/v1/admin/overview", headers=vendor_h).status_code == 403

    assert client.get("/api/v1/admin/overview", headers=_admin_headers()).status_code == 200


def test_login_rate_limit_after_repeated_failures():
    email = f"nosuch_{uuid.uuid4().hex[:10]}@example.com"
    for _ in range(8):
        res = _login(email, "WrongPass!2026")
        assert res.status_code == 401
    blocked = _login(email, "WrongPass!2026")
    assert blocked.status_code == 429
    assert "Retry-After" in blocked.headers


def test_logout_revokes_all_outstanding_tokens():
    reg = _register_builder(f"logout_{uuid.uuid4().hex[:6]}")
    token = reg["access_token"]
    h = {"Authorization": f"Bearer {token}"}
    assert client.get("/api/v1/auth/me", headers=h).status_code == 200
    assert client.post("/api/v1/auth/logout", headers=h).status_code == 200
    # The previously valid token is now rejected.
    assert client.get("/api/v1/auth/me", headers=h).status_code == 401


def test_change_password_invalidates_old_sessions():
    suffix = uuid.uuid4().hex[:6]
    reg = _register_builder(f"chpw_{suffix}")
    old_h = {"Authorization": f"Bearer {reg['access_token']}"}
    changed = client.post(
        "/api/v1/auth/change-password",
        headers=old_h,
        json={"current_password": "BuilderPass!2026", "new_password": "BuilderPass!2027"},
    )
    assert changed.status_code == 200
    assert client.get("/api/v1/auth/me", headers=old_h).status_code == 401
    assert _login(f"sec_chpw_{suffix}@example.com", "BuilderPass!2026").status_code == 401
    assert _login(f"sec_chpw_{suffix}@example.com", "BuilderPass!2027").status_code == 200


def test_password_reset_mock_flow():
    suffix = uuid.uuid4().hex[:6]
    email = f"sec_reset_{suffix}@example.com"
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": email,
            "password": "BuilderPass!2026",
            "full_name": "Reset Builder",
            "org_type": "builder",
            "org_name": f"Reset Builders {suffix}",
        }),
    )
    assert reg.status_code == 200, reg.text

    req = client.post("/api/v1/auth/password-reset/request", json={"email": email})
    assert req.status_code == 200
    debug_token = req.json().get("debug_token")
    assert debug_token  # non-production mock delivery

    # Unknown email returns the same generic response without a token.
    unknown = client.post("/api/v1/auth/password-reset/request", json={"email": f"none_{suffix}@example.com"})
    assert unknown.status_code == 200
    assert "debug_token" not in unknown.json()

    confirm = client.post(
        "/api/v1/auth/password-reset/confirm",
        json={"token": debug_token, "new_password": "BuilderPass!2028"},
    )
    assert confirm.status_code == 200
    # Reset token is single-use.
    assert client.post(
        "/api/v1/auth/password-reset/confirm",
        json={"token": debug_token, "new_password": "BuilderPass!2029"},
    ).status_code == 400
    assert _login(email, "BuilderPass!2028").status_code == 200


def test_admin_2fa_flow_when_enabled(monkeypatch):
    monkeypatch.setattr(auth_module.settings, "ADMIN_2FA_ENABLED", True)
    first = _login("admin@nanjilbuilds.in", "Admin@Nanjil2026")
    assert first.status_code == 200
    body = first.json()
    assert body.get("requires_2fa") is True
    assert body.get("challenge_id")
    assert body.get("debug_code")

    wrong = client.post(
        "/api/v1/auth/login/2fa",
        json={"challenge_id": body["challenge_id"], "code": "000000"},
    )
    # Either 401 (wrong code) or 200 only if the random code happened to be 000000 — impossible.
    assert wrong.status_code == 401

    ok = client.post(
        "/api/v1/auth/login/2fa",
        json={"challenge_id": body["challenge_id"], "code": body["debug_code"]},
    )
    assert ok.status_code == 200
    assert ok.json()["role"] == "admin"
    # Challenge is single-use.
    replay = client.post(
        "/api/v1/auth/login/2fa",
        json={"challenge_id": body["challenge_id"], "code": body["debug_code"]},
    )
    assert replay.status_code == 401


def test_vendor_phone_is_public_and_enquiry_discloses():
    admin_h = _admin_headers()
    # Ensure vnd_0002 is verified.
    toggled = client.post("/api/v1/admin/vendors/vnd_0002/toggle-verify", headers=admin_h)
    if toggled.status_code == 200 and not toggled.json().get("is_verified"):
        client.post("/api/v1/admin/vendors/vnd_0002/toggle-verify", headers=admin_h)

    public_detail = client.get("/api/v1/vendors/vnd_0002")
    assert public_detail.status_code == 200
    assert public_detail.json()["phone"]
    assert "******" not in public_detail.json()["phone"]

    public_list = client.get("/api/v1/vendors", params={"limit": 100})
    assert public_list.status_code == 200
    for item in public_list.json()["items"]:
        phone = item.get("phone") or ""
        assert phone == "" or "******" not in phone, f"unexpected masked phone for {item['id']}: {phone}"

    buyer = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    buyer_h = {"Authorization": f"Bearer {buyer.json()['access_token']}"}
    enquiry = client.post(
        "/api/v1/vendors/vnd_0002/enquiry",
        headers=buyer_h,
        json={"notes": "Audit contact disclosure"},
    )
    assert enquiry.status_code == 200, enquiry.text
    assert enquiry.json()["vendor"]["phone"]
    assert "******" not in enquiry.json()["vendor"]["phone"]

    # Vendors cannot use the enquiry path to harvest other vendors' contacts.
    vendor = _login("vendor@aonebricks.com", "Vendor@AOne2026")
    vendor_h = {"Authorization": f"Bearer {vendor.json()['access_token']}"}
    assert client.post("/api/v1/vendors/vnd_0002/enquiry", headers=vendor_h, json={}).status_code == 403


def test_cors_configuration_has_no_wildcard():
    assert "*" not in settings.CORS_ORIGINS
    assert "http://localhost:3000" in settings.CORS_ORIGINS


def test_webhook_secret_uses_fernet_and_reads_legacy_values():
    plaintext = "whsec_task13_roundtrip"
    encrypted = wh.encrypt_webhook_secret(plaintext)
    assert encrypted.startswith("fernet_v1:")
    assert plaintext not in encrypted
    assert wh.decrypt_webhook_secret(encrypted) == plaintext

    tampered = encrypted[:-4] + ("AAAA" if not encrypted.endswith("AAAA") else "BBBB")
    try:
        wh.decrypt_webhook_secret(tampered)
        assert False, "tampered ciphertext must not decrypt"
    except ValueError:
        pass

    # Legacy enc_v1 payloads remain readable for backwards compatibility.
    enc_key = wh._get_encryption_key()
    nonce = secrets.token_bytes(16)
    pt = b"legacy-secret"
    ks = wh._keystream(enc_key, nonce, len(pt))
    ct = bytes(a ^ b for a, b in zip(pt, ks))
    tag = hmac.new(enc_key, b"tag:" + nonce + ct, hashlib.sha256).digest()
    legacy = "enc_v1:" + base64.urlsafe_b64encode(nonce + ct + tag).decode("ascii")
    assert wh.decrypt_webhook_secret(legacy) == "legacy-secret"


def test_auth_me_valid_invalid_missing_and_inactive():
    suffix = uuid.uuid4().hex[:6]
    reg = _register_builder(f"me_{suffix}")
    user_h = {"Authorization": f"Bearer {reg['access_token']}"}

    valid = client.get("/api/v1/auth/me", headers=user_h)
    assert valid.status_code == 200, valid.text
    body = valid.json()
    assert body["email"] == f"sec_me_{suffix}@example.com"
    assert body["role"] == "buyer"
    assert body["organization"]["type"] == "builder"
    assert body["token_version"] == 0

    missing = client.get("/api/v1/auth/me")
    assert missing.status_code == 401
    assert missing.headers.get("www-authenticate", "").lower().startswith("bearer")

    invalid = client.get("/api/v1/auth/me", headers={"Authorization": "Bearer not-a-real-token"})
    assert invalid.status_code == 401

    # A deactivated account cannot keep using an otherwise valid token.
    admin_h = _admin_headers()
    users = client.get("/api/v1/admin/users?limit=500", headers=admin_h).json()["users"]
    target = next(u for u in users if u["email"] == body["email"])
    deactivated = client.patch(
        f"/api/v1/admin/users/{target['id']}",
        headers=admin_h,
        json={"is_active": False},
    )
    assert deactivated.status_code == 200, deactivated.text
    assert deactivated.json()["is_active"] is False
    assert client.get("/api/v1/auth/me", headers=user_h).status_code == 401


def test_admin_role_org_and_session_reactivation_guards():
    suffix = "admin_guard_" + uuid.uuid4().hex[:8]
    reg = _register_builder(suffix)
    old_h = {"Authorization": f"Bearer {reg['access_token']}"}
    profile = client.get("/api/v1/auth/me", headers=old_h).json()
    admin_h = _admin_headers()
    uid = profile["id"]
    org_id = profile["organization"]["id"]
    url = f"/api/v1/admin/users/{uid}"
    assert client.patch(url, headers=admin_h, json={"role": "admin"}).status_code == 400
    assert client.patch(url, headers=admin_h, json={"role": "vendor"}).status_code == 400
    assert client.patch(url, headers=admin_h, json={"is_active": "false"}).status_code == 422
    changed = client.patch(url, headers=admin_h, json={"role": "viewer"})
    assert changed.status_code == 200, changed.text
    assert client.get("/api/v1/auth/me", headers=old_h).status_code == 401
    login = _login(f"sec_{suffix}@example.com", "BuilderPass!2026")
    assert login.status_code == 200, login.text
    fresh_h = {"Authorization": f"Bearer {login.json()['access_token']}"}
    assert client.get("/api/v1/auth/me", headers=fresh_h).status_code == 200
    toggle = f"/api/v1/admin/organizations/{org_id}/toggle-active"
    suspended = client.post(toggle, headers=admin_h, json={"is_active": False})
    assert suspended.status_code == 200 and suspended.json()["is_active"] is False
    restored = client.post(toggle, headers=admin_h, json={"is_active": True})
    assert restored.status_code == 200 and restored.json()["is_active"] is True
    assert client.get("/api/v1/auth/me", headers=fresh_h).status_code == 401
    assert _login(f"sec_{suffix}@example.com", "BuilderPass!2026").status_code == 200
