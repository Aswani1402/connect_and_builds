"""Stage 9 — Admin Integration Dashboard tests.

Exercises the admin integration monitoring and containment endpoints against the
disposable alembic-migrated DB (never production/Neon):

  * admin authorization boundaries and filter validation
  * secret-free overview with derived health/attention signals
  * delivery retry/terminal failure, scheduled job and notification monitoring
  * disable/enable containment, webhook endpoint toggles, credential revocation
  * cross-integration isolation and audit trail recording
"""
import uuid
from datetime import datetime, timezone

from fastapi.testclient import TestClient

from apps.api.src.core import webhooks as wh_mod
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.models import (
    AuditLog,
    Integration,
    IntegrationCredential,
    NotificationLog,
    RFQ,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
)
from packages.db.session import SessionLocal

client = TestClient(app)
API = "/api/v1"
ADMIN_EMAIL = "admin@nanjilbuilds.in"
ADMIN_PASSWORD = "Admin@Nanjil2026"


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
                "full_name": "Stage9 Builder",
                "org_name": org_name,
                "org_type": "builder",
                "role": "buyer",
            }
        ),
    )
    assert reg.status_code == 200, reg.text
    return {"Authorization": f"Bearer {reg.json()['access_token']}"}


def _create_bundle(tag: str):
    suf = _suf()
    headers = _register_builder(f"stage9_{tag}_{suf}@builder.test", f"Stage9 {tag} {suf}")
    cfg = client.get(f"{API}/integrations/config", headers=headers)
    assert cfg.status_code == 200, cfg.text
    intg = cfg.json()["integration"]

    key_resp = client.post(f"{API}/integrations/api-keys", json={"label": f"Stage9 {tag} {suf}"}, headers=headers)
    assert key_resp.status_code == 200, key_resp.text
    key_data = key_resp.json()

    wh_resp = client.put(
        f"{API}/integrations/webhook",
        json={
            "url": f"https://example.com/hooks/stage9-{tag}-{suf}",
            "subscribed_events": ["rfq.created", "quote.submitted"],
            "is_enabled": True,
        },
        headers=headers,
    )
    assert wh_resp.status_code == 200, wh_resp.text
    wh_body = wh_resp.json()
    config_after = client.get(f"{API}/integrations/config", headers=headers).json()
    endpoint = (config_after.get("webhooks") or [])[0]
    return {
        "suf": suf,
        "headers": headers,
        "integration_id": intg["id"],
        "org_id": intg["org_id"],
        "display_name": intg.get("display_name") or f"Stage9 {tag}",
        "raw_key": key_data["api_key"],
        "credential_id": key_data["id"],
        "endpoint_id": endpoint["id"],
        "signing_secret": wh_body.get("signing_secret"),
    }


def test_stage9_01_admin_overview_authz_filters_and_secret_redaction():
    suf = _suf()
    bundle_a = _create_bundle(f"A{suf}")
    bundle_b = _create_bundle(f"B{suf}")
    admin_h = _login(ADMIN_EMAIL, ADMIN_PASSWORD)

    # Auth boundaries: anonymous, non-admin, and unauthenticated action requests.
    assert client.get(f"{API}/admin/integrations").status_code == 401
    assert client.get(f"{API}/admin/integrations", headers=bundle_a["headers"]).status_code == 403
    assert client.post(
        f"{API}/admin/integrations/{bundle_a['integration_id']}/disable", headers=bundle_a["headers"]
    ).status_code == 403
    assert client.post(
        f"{API}/admin/integrations/{bundle_a['integration_id']}/credentials/revoke-all"
    ).status_code == 401

    overview = client.get(f"{API}/admin/integrations", headers=admin_h)
    assert overview.status_code == 200, overview.text
    body = overview.json()
    ids = {row["integration_id"] for row in body["integrations"]}
    assert bundle_a["integration_id"] in ids and bundle_b["integration_id"] in ids

    row = next(r for r in body["integrations"] if r["integration_id"] == bundle_a["integration_id"])
    assert row["builder_name"].startswith("Stage9 A")
    assert row["is_active"] is True
    assert row["connection_status"] == "connected"
    assert row["health_status"] in {"healthy", "attention"}
    assert row["api_key_status"] == "active"
    assert row["webhook_status"] == "active"
    assert row["credentials"]["active_count"] == 1
    assert row["credentials"]["items"][0]["status"] == "active"
    assert row["webhook"]["configured"] is True
    assert row["webhook"]["endpoint_id"] == bundle_a["endpoint_id"]
    assert "rfq.created" in row["webhook"]["subscribed_events"]
    assert len(row["webhook"]["subscribed_events"]) >= 1
    assert "deliveries" in row and "scheduled_jobs" in row
    assert "status_counts" in body["notifications"]

    # Filters narrow results and reject invalid status values.
    by_org = client.get(f"{API}/admin/integrations?org_id={bundle_a['org_id']}", headers=admin_h)
    assert by_org.status_code == 200, by_org.text
    org_ids = {r["integration_id"] for r in by_org.json()["integrations"]}
    assert bundle_a["integration_id"] in org_ids
    assert bundle_b["integration_id"] not in org_ids

    by_q = client.get(f"{API}/admin/integrations?q={bundle_a['suf']}", headers=admin_h)
    assert by_q.status_code == 200, by_q.text
    q_ids = {r["integration_id"] for r in by_q.json()["integrations"]}
    assert q_ids == {bundle_a["integration_id"]}

    by_status = client.get(f"{API}/admin/integrations?status=connected", headers=admin_h)
    assert by_status.status_code == 200, by_status.text
    assert all(r["connection_status"] == "connected" for r in by_status.json()["integrations"])

    bad_status = client.get(f"{API}/admin/integrations?status=not-a-status", headers=admin_h)
    assert bad_status.status_code == 400

    # Secret material must never be serialized to the admin overview.
    serialized = overview.text.lower()
    forbidden = [
        bundle_a["raw_key"].lower(),
        bundle_b["raw_key"].lower(),
        "api_key_hash",
        "api_key_encrypted",
        "signing_secret",
        "secret_key",
        "enc_v1:",
        "akgcm_",
    ]
    if bundle_a["signing_secret"]:
        forbidden.append(bundle_a["signing_secret"].lower())
    for token in forbidden:
        assert token not in serialized, f"admin overview leaked {token}"

    db = SessionLocal()
    try:
        actions = [a.action for a in db.query(AuditLog).filter(AuditLog.action == "ADMIN_INTEGRATIONS_VIEWED").all()]
        assert actions, "admin overview access must be audited"
    finally:
        db.close()


def test_stage9_02_admin_containment_lifecycle_and_cross_integration_isolation():
    bundle_a = _create_bundle(f"LifeA{_suf()}")
    bundle_b = _create_bundle(f"LifeB{_suf()}")
    admin_h = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    intg_a = bundle_a["integration_id"]

    # Disable integration -> endpoints stop and API key authentication is blocked.
    disable = client.post(
        f"{API}/admin/integrations/{intg_a}/disable",
        json={"reason": "compromised credential"},
        headers=admin_h,
    )
    assert disable.status_code == 200, disable.text
    assert disable.json()["is_enabled"] is False
    assert disable.json()["webhook_endpoints_disabled"] >= 1
    assert client.get(
        f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {bundle_a['raw_key']}"}
    ).status_code == 403

    db = SessionLocal()
    try:
        intg = db.query(Integration).filter(Integration.id == intg_a).first()
        ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.id == bundle_a["endpoint_id"]).first()
        assert intg.is_enabled is False
        assert ep.is_enabled is False
    finally:
        db.close()

    # Re-enable integration: it works again, but endpoints stay disabled until re-enabled explicitly.
    enable = client.post(f"{API}/admin/integrations/{intg_a}/enable", json={"reason": "false alarm"}, headers=admin_h)
    assert enable.status_code == 200, enable.text
    assert client.get(
        f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {bundle_a['raw_key']}"}
    ).status_code == 200
    db = SessionLocal()
    try:
        assert db.query(WebhookEndpoint).filter(WebhookEndpoint.id == bundle_a["endpoint_id"]).first().is_enabled is False
    finally:
        db.close()

    ep_enable = client.post(
        f"{API}/admin/integrations/{intg_a}/webhooks/{bundle_a['endpoint_id']}/enable",
        headers=admin_h,
    )
    assert ep_enable.status_code == 200, ep_enable.text
    assert ep_enable.json()["is_enabled"] is True
    ep_disable = client.post(
        f"{API}/admin/integrations/{intg_a}/webhooks/{bundle_a['endpoint_id']}/disable",
        headers=admin_h,
    )
    assert ep_disable.status_code == 200 and ep_disable.json()["is_enabled"] is False

    # Revoke a single credential: old key is rejected immediately and revocation is idempotent.
    revoke = client.post(
        f"{API}/admin/integrations/{intg_a}/credentials/{bundle_a['credential_id']}/revoke",
        json={"reason": "rotated"},
        headers=admin_h,
    )
    assert revoke.status_code == 200, revoke.text
    revoke_body = revoke.json()
    assert revoke_body["already_revoked"] is False
    assert revoke_body["credential"]["status"] == "revoked"
    assert revoke_body["credential"]["is_active"] is False
    assert client.get(
        f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {bundle_a['raw_key']}"}
    ).status_code == 401

    revoke_again = client.post(
        f"{API}/admin/integrations/{intg_a}/credentials/{bundle_a['credential_id']}/revoke",
        headers=admin_h,
    )
    assert revoke_again.status_code == 200
    assert revoke_again.json()["already_revoked"] is True
    revoke_serialized = revoke.text.lower()
    for token in ("api_key_hash", "api_key_encrypted", "secret_key", bundle_a["raw_key"].lower()):
        assert token not in revoke_serialized

    # Create another key and bulk-revoke all active credentials for the integration.
    second = client.post(f"{API}/integrations/api-keys", json={"label": "second"}, headers=bundle_a["headers"])
    assert second.status_code == 200, second.text
    second_key = second.json()["api_key"]
    revoke_all = client.post(
        f"{API}/admin/integrations/{intg_a}/credentials/revoke-all",
        json={"reason": "containment"},
        headers=admin_h,
    )
    assert revoke_all.status_code == 200, revoke_all.text
    assert revoke_all.json()["revoked_count"] >= 1
    assert client.get(
        f"{API}/integrations/purchase-orders", headers={"Authorization": f"Bearer {second_key}"}
    ).status_code == 401

    # Cross-integration operations must never touch another integration.
    intg_b = bundle_b["integration_id"]
    cross_cred = client.post(
        f"{API}/admin/integrations/{intg_b}/credentials/{bundle_a['credential_id']}/revoke",
        headers=admin_h,
    )
    assert cross_cred.status_code == 404
    cross_ep = client.post(
        f"{API}/admin/integrations/{intg_b}/webhooks/{bundle_a['endpoint_id']}/enable",
        headers=admin_h,
    )
    assert cross_ep.status_code == 404
    missing = client.post(f"{API}/admin/integrations/intg_missing_disable/disable", headers=admin_h)
    assert missing.status_code == 404

    db = SessionLocal()
    try:
        cred = db.query(IntegrationCredential).filter(IntegrationCredential.id == bundle_a["credential_id"]).first()
        assert cred.is_active is False and cred.revoked_at is not None
        actions = {a.action for a in db.query(AuditLog).filter(AuditLog.action.like("ADMIN_INTEGRATION%")).all()}
        for expected in (
            "ADMIN_INTEGRATION_DISABLED",
            "ADMIN_INTEGRATION_ENABLED",
            "ADMIN_INTEGRATION_WEBHOOK_ENABLED",
            "ADMIN_INTEGRATION_WEBHOOK_DISABLED",
            "ADMIN_INTEGRATION_CREDENTIAL_REVOKED",
            "ADMIN_INTEGRATION_CREDENTIALS_REVOKED_ALL",
        ):
            assert expected in actions, f"missing audit action {expected}"
    finally:
        db.close()


def test_stage9_03_delivery_retry_terminal_jobs_and_notification_monitoring():
    bundle = _create_bundle(f"Monitor{_suf()}")
    admin_h = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    intg_id = bundle["integration_id"]
    org_id = bundle["org_id"]
    endpoint_id = bundle["endpoint_id"]
    now = datetime.now(timezone.utc)
    suf = bundle["suf"]

    db = SessionLocal()
    try:
        # Deliveries: one retrying, one terminal failure, one delivered.
        retrying = WebhookDelivery(
            webhook_endpoint_id=endpoint_id,
            integration_id=intg_id,
            org_id=org_id,
            event_id=f"evt_stage9_retry_{suf}",
            event_type="quote.submitted",
            entity_type="rfq",
            entity_id=f"rfq_stage9_{suf}",
            payload_json="{}",
            attempt_count=3,
            status="retrying",
            last_http_status=503,
            last_error="upstream timeout",
            next_retry_at=now,
        )
        failed = WebhookDelivery(
            webhook_endpoint_id=endpoint_id,
            integration_id=intg_id,
            org_id=org_id,
            event_id=f"evt_stage9_failed_{suf}",
            event_type="rfq.comparison_ready",
            entity_type="rfq",
            entity_id=f"rfq_stage9_{suf}",
            payload_json="{}",
            attempt_count=6,
            status="failed",
            last_http_status=500,
            last_error="x" * 500,
        )
        delivered = WebhookDelivery(
            webhook_endpoint_id=endpoint_id,
            integration_id=intg_id,
            org_id=org_id,
            event_id=f"evt_stage9_delivered_{suf}",
            event_type="quote.submitted",
            entity_type="rfq",
            entity_id=f"rfq_stage9_{suf}",
            payload_json="{}",
            attempt_count=1,
            status="delivered",
            last_http_status=200,
            delivered_at=now,
        )
        db.add_all([retrying, failed, delivered])

        # Scheduled job rows when an RFQ is available in the harness DB.
        rfq = db.query(RFQ).first()
        if rfq is not None:
            db.add(
                WebhookScheduledJob(
                    id=f"whj_stage9_fail_{suf}",
                    org_id=org_id,
                    integration_id=intg_id,
                    rfq_id=rfq.id,
                    event_type="rfq.comparison_ready",
                    scheduled_for=now,
                    status="failed",
                    attempts=3,
                    last_error="dispatcher exhausted retries",
                )
            )
            db.add(
                WebhookScheduledJob(
                    id=f"whj_stage9_pending_{suf}",
                    org_id=org_id,
                    integration_id=intg_id,
                    rfq_id=rfq.id,
                    event_type="rfq.comparison_ready",
                    scheduled_for=now,
                    status="pending",
                    attempts=0,
                )
            )

        db.add(
            NotificationLog(
                channel="whatsapp",
                recipient="9876543210",
                template_name="purchase_order_issued",
                status="failed",
                payload="{}",
            )
        )
        db.commit()
    finally:
        db.close()

    overview = client.get(f"{API}/admin/integrations?org_id={org_id}", headers=admin_h)
    assert overview.status_code == 200, overview.text
    body = overview.json()
    row = next(r for r in body["integrations"] if r["integration_id"] == intg_id)
    assert row["retrying_delivery_count"] >= 1
    assert row["terminal_failure_count"] >= 1
    assert row["failed_delivery_count"] >= 2
    assert row["deliveries"]["total_count"] >= 3
    assert row["deliveries"]["retry_attempts_total"] >= 7
    assert row["health_status"] == "attention"
    assert "terminal_delivery_failures" in row["attention_reasons"]
    assert "delivery_retries_pending" in row["attention_reasons"]
    failed_view = next(d for d in row["deliveries"]["recent"] if d["status"] == "failed")
    assert failed_view["last_error"] is not None and len(failed_view["last_error"]) <= 301
    if rfq is not None:
        assert row["scheduled_jobs"]["failed_count"] >= 1
        assert row["scheduled_jobs"]["pending_count"] >= 1
        assert row["scheduled_jobs"]["retry_attempts_total"] >= 3
        assert "scheduled_jobs_failed" in row["attention_reasons"]

    notifications = body["notifications"]
    assert notifications["status_counts"].get("failed", 0) >= 1
    assert any(
        n["template_name"] == "purchase_order_issued" and n["recipient_masked"] == "***10"
        for n in notifications["recent"]
    )
    assert "9876543210" not in overview.text
