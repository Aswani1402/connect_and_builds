"""Exact final digest contract on the disposable migrated SQLAlchemy database."""
import json
import uuid
from datetime import datetime, timedelta, timezone

from apps.api.src.core import webhooks as wh_mod
from packages.db.models import (
    Integration, Organization, Project, Quote, QuoteLineItem, Requirement,
    RequirementLineItem, RFQ, RFQLineItem, User, Vendor, WebhookEndpoint, WebhookDelivery,
)
from apps.api.src.main import app
from packages.db.session import get_db


def test_scheduled_final_comparison_snapshot_excludes_late_revision(monkeypatch):
    """The final event includes latest eligible quotes even with an empty delta."""
    suffix = uuid.uuid4().hex[:8]
    issued = datetime(2026, 12, 2, 9, 2, tzinfo=timezone.utc)

    def at(minutes):
        return issued + timedelta(minutes=minutes)

    secret = "isolated-test-webhook-signing-secret"
    received = []
    # The test's synthetic receiver never leaves the process.
    monkeypatch.setattr(wh_mod, "validate_outbound_webhook_url", lambda *args, **kwargs: None)

    def capture(_url, raw, headers, timeout=5):
        assert headers["X-Nanjil-Signature"] == wh_mod.sign_webhook_payload(
            secret, int(headers["X-Nanjil-Timestamp"]), raw
        )
        received.append(json.loads(raw))
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", capture)
    # Obtain the same migrated disposable database actually bound to the app.
    dependency = app.dependency_overrides[get_db]()
    db = next(dependency)
    try:
        org = Organization(name="Digest test", slug=f"digest-{suffix}", org_type="builder", is_active=True)
        db.add(org); db.flush()
        user = User(org_id=org.id, email=f"digest-{suffix}@example.test", full_name="Test buyer",
                    role="buyer", hashed_password="unused-test-only", is_active=True)
        project = Project(org_id=org.id, name="Test site", project_code=f"test-project-{suffix}", site_address="Test")
        intg = Integration(org_id=org.id, display_name="Digest test integration", is_enabled=True)
        db.add_all([user, project, intg]); db.flush()
        req = Requirement(org_id=org.id, project_id=project.id, title="Scheduled digest test",
                          delivery_address="Test", created_by=user.id)
        db.add(req); db.flush()
        line = RequirementLineItem(requirement_id=req.id, material_name="Cement", subcategory_name="Test",
                                   quantity=2, unit="Bags", external_item_id="AMAL-CEMENT")
        rfq = RFQ(org_id=org.id, requirement_id=req.id, rfq_number=f"TEST-RFQ-{suffix}",
                  status="open", collection_generation=1)
        db.add_all([line, rfq]); db.flush()
        rfq_line = RFQLineItem(rfq_id=rfq.id, requirement_line_item_id=line.id, issue_order=1)
        vendors = [
            Vendor(name=f"Digest {name}", phone="0000000000", town="Test", pincode="000000", is_public_directory=False)
            for name in ("A", "B")
        ]
        db.add_all([rfq_line, *vendors]); db.flush()

        def add(vendor_id, rev, mins, total):
            q = Quote(rfq_id=rfq.id, vendor_id=vendor_id,
                      quote_number=f"TEST-Q-{suffix}-{mins}", revision_number=rev,
                      status="submitted", created_at=at(mins).replace(tzinfo=None),
                      subtotal_paise=total, total_paise=total)
            db.add(q); db.flush()
            db.add(QuoteLineItem(quote_id=q.id, requirement_line_item_id=line.id,
                                 material_name=line.material_name, quantity=2, unit="Bags",
                                 unit_price_paise=total // 2, tax_basis_paise=total, total_paise=total))
            db.flush()
            return q.id

        a1 = add(vendors[0].id, 1, 5, 400000)
        b1 = add(vendors[1].id, 1, 20, 300000)
        a2 = add(vendors[0].id, 2, 35, 350000)
        add(vendors[0].id, 3, 62, 100000)  # outside the fixed final cutoff
        endpoint = WebhookEndpoint(integration_id=intg.id, org_id=rfq.org_id,
            url="https://example.com/final-comparison", signing_secret_encrypted=wh_mod.encrypt_webhook_secret(secret),
            secret_prefix=secret[:8], subscribed_events=json.dumps(["rfq.comparison_ready"]), is_enabled=True)
        db.add(endpoint); db.commit()
        stages = (("15", 15, [a1], 1, 0), ("30", 30, [b1], 2, 0),
                  ("45", 45, [a2], 3, 1), ("final", 60, [], 3, 0))
        for stage, minute, delta, count, revised in stages:
            digest = {"stage": stage, "generation": 1, "quote_ids": delta,
                      "new_count": len(delta) - revised, "revised_count": revised,
                      "cumulative_count": count}
            ids = wh_mod.emit_integration_event_best_effort(
                db, org_id=rfq.org_id, entity_type="rfq", entity_id=rfq.id,
                event_type="rfq.comparison_ready", rfq=rfq,
                event_id=f"evt_final_test_{suffix}_{stage}",
                extra_data={"digest": digest, "comparison_cutoff": at(minute).isoformat()},
                raise_on_error=True,
            )
            assert ids
            assert db.query(WebhookDelivery).filter(WebhookDelivery.id == ids[0]).one().status == "delivered"
        assert [p["comparison_scope"] for p in received] == ["delta", "delta", "delta", "final_snapshot"]
        assert [[q["quote_id"] for q in p["comparison"]["comparison_matrix"]] for p in received[:3]] == [[a1], [b1], [a2]]
        final = received[-1]
        assert final["digest"]["quote_ids"] == []
        assert final["digest"]["cumulative_count"] == 3
        assert final["comparison"]["quotes_count"] == 2
        assert [q["quote_id"] for q in final["comparison"]["comparison_matrix"]] == [b1, a2]
        assert all(q["items"][0]["external_item_id"] == "AMAL-CEMENT" for q in final["comparison"]["comparison_matrix"])
        assert final["comparison"]["recommendation"]["recommended_quote_id"] == b1
        endpoint.is_enabled = False
        db.commit()
    finally:
        dependency.close()
