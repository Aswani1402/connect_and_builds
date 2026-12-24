import uuid

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import IntegrationCredential

client = TestClient(app)
API = "/api/v1"


def _suf() -> str:
    return uuid.uuid4().hex[:8]


def _login(email: str, password: str) -> dict:
    resp = client.post(f"{API}/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _register_builder(email: str, org_name: str) -> dict:
    reg = client.post(
        f"{API}/auth/register",
        json=registration_payload(
            {
                "email": email,
                "password": "BuilderPass@2026",
                "full_name": "Stage3 Builder",
                "org_name": org_name,
                "org_type": "builder",
                "role": "buyer",
            }
        ),
    )
    assert reg.status_code == 200, reg.text
    token = reg.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def test_stage3_enable_disable_blocks_auth_and_org_isolation(monkeypatch):
    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)

    suf = _suf()
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    other_h = _register_builder(f"stage3_other_{suf}@builder.test", f"Stage3 Other {suf}")

    cfg = client.get(f"{API}/integrations/config", headers=buyer_h)
    assert cfg.status_code == 200, cfg.text
    cfg_data = cfg.json()
    intg_id = cfg_data["integration"]["id"]
    assert cfg_data["integration"]["is_enabled"] is True

    # Create key for org A
    key_resp = client.post(f"{API}/integrations/api-keys", json={"label": f"S3 {suf}"}, headers=buyer_h)
    assert key_resp.status_code == 200, key_resp.text
    key_data = key_resp.json()
    raw_key = key_data["api_key"]
    key_id = key_data["id"]
    assert raw_key.startswith("nb_test_")
    # secret material is never returned in config
    config_after = client.get(f"{API}/integrations/config", headers=buyer_h).json()
    assert all("api_key" not in k and "api_key_hash" not in k and "secret_key" not in k for k in config_after.get("api_keys", []))

    # Org B cannot revoke org A key
    revoke_other = client.post(f"{API}/integrations/api-keys/{key_id}/revoke", headers=other_h)
    assert revoke_other.status_code == 404

    # Disable integration -> existing key must not authenticate
    disable = client.patch(f"{API}/integrations/config", json={"is_enabled": False, "display_name": f"S3 Disabled {suf}"}, headers=buyer_h)
    assert disable.status_code == 200, disable.text
    assert disable.json()["is_enabled"] is False

    blocked = client.get(f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {raw_key}"})
    assert blocked.status_code == 403

    # Re-enable -> key works again
    enable = client.patch(f"{API}/integrations/config", json={"is_enabled": True}, headers=buyer_h)
    assert enable.status_code == 200
    assert enable.json()["is_enabled"] is True
    ok = client.get(f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {raw_key}"})
    assert ok.status_code == 200

    # Regenerate rotates secret; old key rejected
    regen = client.post(f"{API}/integrations/api-keys/{key_id}/regenerate", headers=buyer_h)
    assert regen.status_code == 200, regen.text
    new_key = regen.json()["api_key"]
    assert new_key != raw_key
    assert client.get(f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {raw_key}"}).status_code == 401
    assert client.get(f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {new_key}"}).status_code == 200

    # Revoke -> rejected
    revoke = client.post(f"{API}/integrations/api-keys/{key_id}/revoke", headers=buyer_h)
    assert revoke.status_code == 200
    assert client.get(f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {new_key}"}).status_code == 401

    # Config remains org-scoped (other org gets its own config/integration)
    other_cfg = client.get(f"{API}/integrations/config", headers=other_h)
    assert other_cfg.status_code == 200
    assert other_cfg.json()["integration"]["id"] != intg_id
    assert other_cfg.json()["integration"]["org_id"] != cfg_data["integration"]["org_id"]

    # Stored credential is hash-only
    db = SessionLocal()
    try:
        cred = db.query(IntegrationCredential).filter(IntegrationCredential.id == key_id).first()
        assert cred is not None
        assert cred.secret_key == "[bearer_hashed_only]"
        assert cred.api_key_hash and cred.api_key_hash != raw_key and cred.api_key_hash != new_key
        assert cred.api_key_encrypted is None
    finally:
        db.close()


def test_stage3_webhook_config_validation_ssrf_and_secret_redaction(monkeypatch):
    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)

    suf = _suf()
    # Dedicated builder org so this test never mutates the shared seeded buyer's webhook.
    buyer_h = _register_builder(f"stage3_wh_{suf}@builder.test", f"Stage3 Webhook {suf}")

    # Unsafe URL rejected
    bad = client.put(
        f"{API}/integrations/webhook",
        json={"url": "http://127.0.0.1/internal", "subscribed_events": ["rfq.created"], "is_enabled": True},
        headers=buyer_h,
    )
    assert bad.status_code == 422

    # Invalid event config falls back to safe defaults (no crash)
    ok = client.put(
        f"{API}/integrations/webhook",
        json={"url": "https://example.com/hooks/nanjil-stage3", "subscribed_events": ["not.real"], "is_enabled": True},
        headers=buyer_h,
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["url"] == "https://example.com/hooks/nanjil-stage3"
    assert body["is_enabled"] is True
    assert body["subscribed_events"]  # defaults applied
    # secret shown only on creation/rotation; config endpoint must not expose hash/secret
    cfg = client.get(f"{API}/integrations/config", headers=buyer_h).json()
    wh = (cfg.get("webhooks") or [{}])[0]
    assert "signing_secret_encrypted" not in wh
    assert "signing_secret" not in wh
    assert wh.get("secret_prefix")

def test_stage3_custom_amal_webhook_secret(monkeypatch):
    import hashlib
    import hmac
    import secrets

    captured = []
    def _fake_post(url, body_bytes, headers, timeout=5.0):
        captured.append((body_bytes, headers))
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)
    suf = _suf()
    auth = _register_builder(f"stage3_custom_{suf}@builder.test", f"Stage3 Custom {suf}")
    custom = secrets.token_hex(32) + " AMAL "
    def save(**body):
        return client.put(f"{API}/integrations/webhook", json={"url": "https://example.com/hooks/amal", **body}, headers=auth)

    response = save(signing_secret=custom)
    assert response.status_code == 200, response.text
    assert response.json()["custom_secret_saved"] is True
    assert "signing_secret" not in response.json()
    assert response.json()["secret_prefix"] == "custom"
    assert custom not in client.get(f"{API}/integrations/config", headers=auth).text
    assert save().status_code == 200
    for bad in (dict(signing_secret="short"), dict(signing_secret=custom, rotate_secret=True), dict(signing_secret=custom + "\n")):
        assert save(**bad).status_code == 422

    def check_signature(secret):
        response = client.post(f"{API}/integrations/webhook/test", headers=auth)
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "delivered"
        raw, headers = captured[-1]
        expected = "sha256=" + hmac.new(secret.encode(), str(headers["X-Nanjil-Timestamp"]).encode() + b"." + raw, hashlib.sha256).hexdigest()
        assert headers["X-Nanjil-Signature"] == expected

    check_signature(custom)
    replacement = secrets.token_hex(32)
    assert save(signing_secret=replacement).json()["custom_secret_saved"] is True
    check_signature(replacement)
    generated = save(rotate_secret=True).json()["signing_secret"]
    assert generated.startswith("whsec_")
    check_signature(generated)
