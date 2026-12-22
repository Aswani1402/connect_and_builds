"""Cross-Stage Integration Test for Item 5 Stages 1-5.

This test verifies the complete workflow:
1. Builder configures an external integration
2. External system submits a material purchase list
3. System creates the RFQ
4. Vendors are invited or notified
5. Vendors submit quotations
6. Vendors revise quotations
7. Builder receives updates and digests
8. Collection deadline can be extended safely
9. All events and delivery outcomes are traceable

And validates that organization ownership, RFQ ownership, idempotency, 
events and notifications work consistently across stages.
"""
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


class TestCrossStageIntegration:
    """Complete cross-stage integration workflow test."""
    
    @pytest.fixture(autouse=True)
    def setup(self):
        self.suf = uuid.uuid4().hex[:8]
    
    def _login_builder(self):
        """Register and login as a builder."""
        email = f"builder_cross_{self.suf}@example.com"
        reg = client.post("/api/v1/auth/register", json=registration_payload({
            "email": email,
            "password": "BuilderPass@2026",
            "full_name": "Cross Stage Builder",
            "phone": "9840001111",
            "business_name": f"Cross Stage Builders {self.suf}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Cross Stage Site",
            "org_type": "builder",
        }))
        assert reg.status_code == 200, reg.text
        return {"Authorization": f"Bearer {reg.json()['access_token']}"}
    
    def _login_builder2(self):
        """Register and login as a second builder."""
        email = f"builder2_cross_{self.suf}@example.com"
        reg = client.post("/api/v1/auth/register", json=registration_payload({
            "email": email,
            "password": "BuilderPass@2026",
            "full_name": "Builder 2",
            "phone": "9840002222",
            "business_name": f"Builder 2 {self.suf}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Site 2",
            "org_type": "builder",
        }))
        assert reg.status_code == 200, reg.text
        return {"Authorization": f"Bearer {reg.json()['access_token']}"}
    
    def _login_admin(self):
        """Get admin token (seeded platform administrator)."""
        resp = client.post("/api/v1/auth/login", data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"})
        assert resp.status_code == 200, resp.text
        return {"Authorization": f"Bearer {resp.json()['access_token']}"}
    
    def _register_and_approve_vendor(self, admin_h, name_suffix: str):
        """Register a vendor and approve them."""
        vname = f"Cross Vendor {name_suffix} {self.suf}"
        vphone = f"98400{uuid.uuid4().int % 100000:05d}"
        
        reg = client.post("/api/v1/auth/register", json=registration_payload({
            "email": f"vendor_cross_{name_suffix}_{self.suf}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{vname} Rep",
            "phone": vphone,
            "business_name": vname,
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Main Market, Nagercoil",
            "org_type": "vendor",
        }))
        assert reg.status_code == 200, reg.text
        vendor_id = reg.json()["vendor_id"]
        vendor_token = reg.json()["access_token"]
        
        # Approve vendor
        q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_h).json()
        verif = next((x for x in q if x.get("vendor_id") == vendor_id), None)
        if verif:
            client.post(
                f"/api/v1/admin/verifications/{verif['id']}/review",
                json={"decision": "approve"},
                headers=admin_h,
            )
        
        return vendor_id, {"Authorization": f"Bearer {vendor_token}"}
    
    def test_full_cross_stage_workflow(self):
        """Test the complete Item 5 workflow across all 5 stages."""
        # ============================================================
        # Stage 3: Builder configures external integration (Integration Management)
        # ============================================================
        builder_h = self._login_builder()
        
        # Create integration API key
        api_key_resp = client.post(
            "/api/v1/integrations/api-keys",
            json={"label": f"Cross Stage API {self.suf}"},
            headers=builder_h,
        )
        assert api_key_resp.status_code == 200, api_key_resp.text
        api_key = api_key_resp.json()["api_key"]
        api_key_id = api_key_resp.json()["id"]
        
        api_headers = {"Authorization": f"Bearer {api_key}"}
        
        # Configure webhook
        webhook_resp = client.put(
            "/api/v1/integrations/webhook",
            json={
                "url": "https://example.com/webhook",
                "subscribed_events": ["rfq.created", "quote.received", "rfq.completed", "rfq.collection_extended"],
                "is_enabled": True,
            },
            headers=builder_h,
        )
        assert webhook_resp.status_code == 200, webhook_resp.text
        webhook_secret = webhook_resp.json().get("signing_secret")
        
        # ============================================================
        # Stage 4: External system submits material purchase list (External Purchase API)
        # ============================================================
        builder_ref = f"CROSS-STAGE-{self.suf}"
        ext_vendor_ref = f"EXT-{self.suf}"
        
        idem_key = f"idem-cross-{self.suf}"
        purchase_body = {
            "builder_reference": builder_ref,
            "delivery_location": "Cross Stage Site, Nagercoil",
            "required_by": (datetime.now(timezone.utc) + timedelta(days=7)).date().isoformat(),
            "title": f"Cross Stage Requirement {self.suf}",
            "items": [
                {"material": "OPC 53 Grade Cement", "quantity": 100, "unit": "Bags", "brand": "Ramco", "specifications": "Fresh batch"},
                {"material": "M-Sand", "quantity": 50, "unit": "Units", "brand": "Local", "specifications": "Washed"},
            ],
            "external_vendors": [
                {"vendor_ref": ext_vendor_ref, "name": f"External Supplier {self.suf}"},
            ],
        }
        
        # First submission
        req_resp = client.post(
            "/api/v1/integrations/requirements",
            json=purchase_body,
            headers={"Authorization": f"Bearer {api_key}", "Idempotency-Key": idem_key},
        )
        assert req_resp.status_code == 200, req_resp.text
        req_data = req_resp.json()
        rfq_id = req_data["rfq_id"]
        req_id = req_data["requirement_id"]
        
        assert req_data["status"] == "rfq_created"
        assert req_data["invited_vendors_count"] >= 1  # External vendor
        assert req_data["builder_reference"] == builder_ref
        assert req_data["public_link"] is not None
        assert len(req_data["quote_links"]) >= 1
        
        # Verify idempotency replay returns same RFQ
        req_resp2 = client.post(
            "/api/v1/integrations/requirements",
            json=purchase_body,
            headers={"Authorization": f"Bearer {api_key}", "Idempotency-Key": idem_key},
        )
        assert req_resp2.status_code == 200, req_resp2.text
        assert req_resp2.json()["duplicate"] is True
        assert req_resp2.json()["rfq_id"] == rfq_id
        
        # Verify duplicate external reference is blocked
        req_resp3 = client.post(
            "/api/v1/integrations/requirements",
            json=purchase_body,
            headers={"Authorization": f"Bearer {api_key}", "Idempotency-Key": f"{idem_key}-different"},
        )
        assert req_resp3.status_code == 409, req_resp3.text
        assert req_resp3.json()["duplicate"] is True
        
        # ============================================================
        # Stage 3 (cont): Verify integration events and webhooks
        # ============================================================
        # Check integration config shows the RFQ
        config_resp = client.get("/api/v1/integrations/config", headers=builder_h)
        assert config_resp.status_code == 200
        config = config_resp.json()
        assert len(config["recent_inbound_requirements"]) >= 1
        recent = next(r for r in config["recent_inbound_requirements"] if r["external_id"] == builder_ref)
        assert recent["id"] == req_id
        
        # ============================================================
        # Stage 4 (cont): Builder distributes RFQ to vendors (Vendor Distribution)
        # ============================================================
        admin_h = self._login_admin()
        vendor_a_id, vendor_a_h = self._register_and_approve_vendor(admin_h, "A")
        vendor_b_id, vendor_b_h = self._register_and_approve_vendor(admin_h, "B")
        
        # Distribute to platform vendors
        dist_resp = client.post(
            f"/api/v1/procurement/rfqs/{rfq_id}/invite-links",
            json={
                "vendor_ids": [vendor_a_id, vendor_b_id],
                "auto_match": False,
                "send_notifications": True,
            },
            headers=builder_h,
        )
        assert dist_resp.status_code == 200, dist_resp.text
        dist_data = dist_resp.json()
        assert dist_data["new_invitations"] == 2
        
        # Get vendor-specific tokens
        vendor_tokens = {}
        for v in dist_data["invited_vendors"]:
            if v["vendor_id"] in [vendor_a_id, vendor_b_id]:
                token = parse_qs(urlparse(v["signed_path"]).query)["t"][0]
                vendor_tokens[v["vendor_id"]] = token
        
        assert len(vendor_tokens) == 2
        
        # Get external vendor token from inbound API response
        ext_link = next(l for l in req_data["quote_links"] if l["vendor_source"] == "external")
        ext_token = parse_qs(urlparse(ext_link["signed_path"]).query)["t"][0]
        ext_vendor_id = ext_link["vendor_id"]
        
        # Verify external vendor is hidden from public directory
        from packages.db.session import SessionLocal
        from packages.db.models import Vendor
        with SessionLocal() as db:
            ext_vendor = db.query(Vendor).filter(Vendor.id == ext_vendor_id).first()
            assert ext_vendor is not None
            assert ext_vendor.is_public_directory is False
            assert ext_vendor.lead_origin == "BUILDER_EXTERNAL"
            assert ext_vendor.org_id is None
        
        # ============================================================
        # Stage 5: Vendors submit quotations (Vendor Quotation Workflow)
        # ============================================================
        def make_quote_payload(rfq_id, token, price_cement, price_sand, delivery=250000):
            return {
                "rfq_id": rfq_id,
                "invite_token": token,
                "delivery_paise": delivery,
                "payment_terms": "30 days net",
                "delivery_timeline": "Within 5 days",
                "vendor_name": "Test Shop",
                "contact_person": "Owner",
                "contact_phone": "9876543210",
                "gstin": "33AAAAA0000A1Z5",
                "items": [
                    {"material_name": "OPC 53 Grade Cement", "quantity": 100, "unit": "Bags", "unit_price_paise": price_cement, "tax_rate_bps": 2800},
                    {"material_name": "M-Sand", "quantity": 50, "unit": "Units", "unit_price_paise": price_sand, "tax_rate_bps": 1800},
                ],
            }
        
        # Vendor A submits
        quote_a_resp = client.post("/api/v1/procurement/quotes", json=make_quote_payload(rfq_id, vendor_tokens[vendor_a_id], 39000, 1200))
        assert quote_a_resp.status_code == 200, quote_a_resp.text
        quote_a_id = quote_a_resp.json()["quote_id"]
        
        # Vendor B submits
        quote_b_resp = client.post("/api/v1/procurement/quotes", json=make_quote_payload(rfq_id, vendor_tokens[vendor_b_id], 38500, 1150))
        assert quote_b_resp.status_code == 200, quote_b_resp.text
        quote_b_id = quote_b_resp.json()["quote_id"]
        
        # External vendor submits
        quote_ext_resp = client.post("/api/v1/procurement/quotes", json=make_quote_payload(rfq_id, ext_token, 38000, 1100))
        assert quote_ext_resp.status_code == 200, quote_ext_resp.text
        quote_ext_id = quote_ext_resp.json()["quote_id"]
        
        # Verify all three quotes exist
        with SessionLocal() as db:
            from packages.db.models import Quote
            quotes = db.query(Quote).filter(Quote.rfq_id == rfq_id).all()
            assert len(quotes) == 3
            vendor_ids = {q.vendor_id for q in quotes}
            assert vendor_ids == {vendor_a_id, vendor_b_id, ext_vendor_id}
        
        # ============================================================
        # Stage 5 (cont): Vendors revise quotations
        # ============================================================
        # Vendor A revises
        quote_a_rev = client.post("/api/v1/procurement/quotes", json=make_quote_payload(rfq_id, vendor_tokens[vendor_a_id], 37500, 1100))
        assert quote_a_rev.status_code == 200, quote_a_rev.text
        quote_a_rev_id = quote_a_rev.json()["quote_id"]
        assert quote_a_rev_id != quote_a_id  # New quote created
        
        # Verify total quotes = 4 (3 original + 1 revision)
        with SessionLocal() as db:
            from packages.db.models import Quote
            quotes = db.query(Quote).filter(Quote.rfq_id == rfq_id).all()
            assert len(quotes) == 4
        
        # Verify duplicate submission is detected as unchanged (exact same content)
        quote_a_dup = client.post("/api/v1/procurement/quotes", json=make_quote_payload(rfq_id, vendor_tokens[vendor_a_id], 37500, 1100))
        assert quote_a_dup.status_code == 200, quote_a_dup.text
        assert quote_a_dup.json()["submission_outcome"] == "unchanged"
        assert quote_a_dup.json()["quote_id"] == quote_a_rev_id
        
        # ============================================================
        # Stage 5 (cont): Builder receives updates and digests
        # ============================================================
        # Check comparison matrix
        cmp_resp = client.get(f"/api/v1/procurement/quotes/compare/{rfq_id}", headers=builder_h)
        assert cmp_resp.status_code == 200
        cmp_data = cmp_resp.json()
        assert cmp_data["quotes_count"] == 4  # 3 vendors, 1 revision
        
        # Check digest status
        digest_resp = client.get(
            f"/api/v1/integrations/rfqs/{rfq_id}/digest-status",
            headers=api_headers,
        )
        assert digest_resp.status_code == 200
        digest = digest_resp.json()
        assert digest["generation"] >= 1
        assert isinstance(digest["current_generation_checkpoints"], int)
        assert isinstance(digest["scheduled_jobs"], list)
        
        # ============================================================
        # Stage 1: Collection deadline extension
        # ============================================================
        request_key = f"ext-cross-{self.suf}"
        ext_resp = client.post(
            f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
            json={"extension_minutes": 60, "request_key": request_key},
            headers=api_headers,
        )
        assert ext_resp.status_code == 200, ext_resp.text
        ext_data = ext_resp.json()
        assert ext_data["replay"] is False
        assert ext_data["collection_extended_count"] == 1
        assert ext_data["generation"] == 2
        assert len(ext_data.get("scheduled_checkpoints") or []) == 4
        
        # Replay with same key returns same result
        ext_resp2 = client.post(
            f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
            json={"extension_minutes": 60, "request_key": request_key},
            headers=api_headers,
        )
        assert ext_resp2.status_code == 200
        assert ext_resp2.json()["replay"] is True
        assert ext_resp2.json()["generation"] == 2
        
        # Different key extends again
        ext_resp3 = client.post(
            f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
            json={"extension_minutes": 30, "request_key": f"{request_key}-b"},
            headers=api_headers,
        )
        assert ext_resp3.status_code == 200
        assert ext_resp3.json()["collection_extended_count"] == 2
        assert ext_resp3.json()["generation"] == 3
        
        # ============================================================
        # Cross-cutting: Organization isolation
        # ============================================================
        # Create another builder org
        builder2_h = self._login_builder2()
        
        # Create API key for builder 2
        api_key2_resp = client.post(
            "/api/v1/integrations/api-keys",
            json={"label": "Builder 2 Key"},
            headers=builder2_h,
        )
        assert api_key2_resp.status_code == 200, api_key2_resp.text
        api_key2 = api_key2_resp.json()["api_key"]
        api2_headers = {"Authorization": f"Bearer {api_key2}"}
        
        # Builder 2 cannot access builder 1's RFQ
        get_resp = client.get(f"/api/v1/integrations/rfqs/{rfq_id}", headers=api2_headers)
        assert get_resp.status_code in (403, 404)
        
        get_digest = client.get(f"/api/v1/integrations/rfqs/{rfq_id}/digest-status", headers=api2_headers)
        assert get_digest.status_code == 404
        
        # Builder 2 cannot extend builder 1's RFQ
        ext_fail = client.post(
            f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
            json={"extension_minutes": 60, "request_key": f"ext-fail-{self.suf}"},
            headers=api2_headers,
        )
        assert ext_fail.status_code == 404
        
        # ============================================================
        # Cross-cutting: Event traceability
        # ============================================================
        # Check webhook deliveries
        deliveries_resp = client.get("/api/v1/integrations/config", headers=builder_h)
        assert deliveries_resp.status_code == 200
        deliveries = deliveries_resp.json()["deliveries"]
        
        # Should have at least rfq.created events
        rfq_created = [d for d in deliveries if d["event_type"] == "rfq.created"]
        assert len(rfq_created) >= 1
        
        # Should have quote.received events
        quote_received = [d for d in deliveries if d["event_type"] == "quote.received"]
        assert len(quote_received) >= 3  # At least one per vendor
        
        # Should have collection_extended event
        coll_ext = [d for d in deliveries if d["event_type"] == "rfq.collection_extended"]
        assert len(coll_ext) >= 1
        
        # Verify event IDs are stable (no duplicates on replay)
        event_ids = [d["event_id"] for d in deliveries]
        assert len(event_ids) == len(set(event_ids)), "Duplicate event IDs found"
        
        # ============================================================
        # Final verification: Complete traceability
        # ============================================================
        # Requirement -> RFQ -> Invitations -> Quotes -> Extensions -> Events
        with SessionLocal() as db:
            from packages.db.models import (
                Requirement, RFQ, RFQVendorInvitation, Quote, 
                RFQCollectionExtension, RFQDigestCheckpoint, WebhookDelivery
            )
            
            # Requirement exists with external_id
            req = db.query(Requirement).filter(Requirement.id == req_id).first()
            assert req is not None
            assert req.external_id == builder_ref
            assert req.org_id == config["integration"]["org_id"]
            
            # RFQ exists
            rfq = db.query(RFQ).filter(RFQ.id == rfq_id).first()
            assert rfq is not None
            assert rfq.status == "open"
            
            # Invitations exist for all 3 vendors
            invs = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq_id).all()
            assert len(invs) == 3
            inv_vendor_ids = {inv.vendor_id for inv in invs}
            assert inv_vendor_ids == {vendor_a_id, vendor_b_id, ext_vendor_id}
            
            # Quotes exist
            quotes = db.query(Quote).filter(Quote.rfq_id == rfq_id).all()
            assert len(quotes) == 4  # 3 vendors + 1 revision
            
            # Extensions persisted
            extensions = db.query(RFQCollectionExtension).filter(RFQCollectionExtension.rfq_id == rfq_id).all()
            assert len(extensions) == 2  # 2 unique extensions
            assert extensions[0].generation == 2
            assert extensions[1].generation == 3
            
            # Digest checkpoints for generations
            checkpoints = db.query(RFQDigestCheckpoint).filter(RFQDigestCheckpoint.rfq_id == rfq_id).all()
            gen1_cps = [c for c in checkpoints if c.generation == 1]
            gen2_cps = [c for c in checkpoints if c.generation == 2]
            gen3_cps = [c for c in checkpoints if c.generation == 3]
            assert len(gen1_cps) <= 4
            assert len(gen2_cps) == 4  # 15, 30, 45, final
            assert len(gen3_cps) == 4  # 15, 30, 45, final
            
            # Webhook deliveries persisted
            deliveries = db.query(WebhookDelivery).filter(WebhookDelivery.org_id == req.org_id).all()
            assert len(deliveries) >= 4  # rfq.created + 3 quotes + collection_extended
            
        print("✅ Cross-stage integration test PASSED - Complete workflow verified!")

    def test_stage10_builder_vendor_admin_end_to_end_comparison_award(self):
        """Stage 10 E2E: integration -> RFQ -> distribution -> quotes -> compare ->
        award, plus admin integration monitoring/containment."""
        builder_h = self._login_builder()
        api_key_resp = client.post(
            "/api/v1/integrations/api-keys",
            json={"label": f"Stage10 E2E {self.suf}"},
            headers=builder_h,
        )
        assert api_key_resp.status_code == 200, api_key_resp.text
        api_key = api_key_resp.json()["api_key"]
        api_headers = {"Authorization": f"Bearer {api_key}"}

        webhook_resp = client.put(
            "/api/v1/integrations/webhook",
            json={
                "url": f"https://example.com/webhook/stage10-{self.suf}",
                "subscribed_events": ["rfq.created", "quote.received"],
                "is_enabled": True,
            },
            headers=builder_h,
        )
        assert webhook_resp.status_code == 200, webhook_resp.text

        builder_ref = f"STAGE10-E2E-{self.suf}"
        req_resp = client.post(
            "/api/v1/integrations/requirements",
            json={
                "builder_reference": builder_ref,
                "delivery_location": "Stage10 E2E Site, Nagercoil",
                "required_by": (datetime.now(timezone.utc) + timedelta(days=10)).date().isoformat(),
                "title": f"Stage10 E2E RFQ {self.suf}",
                "items": [
                    {"material": "OPC 53 Grade Cement", "quantity": 100, "unit": "Bags", "specifications": "Fresh"},
                    {"material": "M-Sand", "quantity": 50, "unit": "Units", "specifications": "Washed"},
                ],
                "external_vendors": [
                    {"vendor_ref": f"STAGE10-EXT-{self.suf}", "name": f"Stage10 External {self.suf}"},
                ],
            },
            headers={**api_headers, "Idempotency-Key": f"idem-stage10-{self.suf}"},
        )
        assert req_resp.status_code == 200, req_resp.text
        rfq_id = req_resp.json()["rfq_id"]

        admin_h = self._login_admin()
        vendor_a_id, _ = self._register_and_approve_vendor(admin_h, "S10A")
        vendor_b_id, _ = self._register_and_approve_vendor(admin_h, "S10B")
        dist = client.post(
            f"/api/v1/procurement/rfqs/{rfq_id}/invite-links",
            json={"vendor_ids": [vendor_a_id, vendor_b_id], "auto_match": False, "send_notifications": False},
            headers=builder_h,
        )
        assert dist.status_code == 200, dist.text
        tokens = {}
        for v in dist.json()["invited_vendors"]:
            if v["vendor_id"] in (vendor_a_id, vendor_b_id):
                tokens[v["vendor_id"]] = parse_qs(urlparse(v["signed_path"]).query)["t"][0]
        assert set(tokens) == {vendor_a_id, vendor_b_id}

        def quote_payload(vendor_id: str, prices: dict, include=None):
            token = tokens[vendor_id]
            form_resp = client.get(f"/api/v1/procurement/public-form/{rfq_id}?t={token}")
            assert form_resp.status_code == 200, form_resp.text
            form = form_resp.json()
            items = []
            for li in form["line_items"]:
                name = li["material_name"]
                if include is not None and name not in include:
                    continue
                items.append({
                    "requirement_line_item_id": li["requirement_line_item_id"],
                    "material_name": name,
                    "quantity": int(li["quantity"]),
                    "unit": li["unit"],
                    "unit_price_paise": int(prices[name]),
                    "tax_rate_bps": 1800,
                })
            return {
                "rfq_id": form["rfq_id"],
                "invite_token": token,
                "payment_terms": "20 days net",
                "delivery_timeline": "Within 7 days",
                "delivery_paise": 1000,
                "vendor_name": f"Stage10 Vendor {vendor_id}",
                "contact_person": "Owner",
                "contact_phone": "9876543210",
                "gstin": "33AAAAA0000A1Z5",
                "items": items,
            }

        # Vendor A submits then revises (latest revision must supersede old one).
        a_first = client.post(
            "/api/v1/procurement/quotes",
            json=quote_payload(vendor_a_id, {"OPC 53 Grade Cement": 1100, "M-Sand": 550}),
        )
        assert a_first.status_code == 200, a_first.text
        a_first_id = a_first.json()["quote_id"]
        a_rev = client.post(
            "/api/v1/procurement/quotes",
            json=quote_payload(vendor_a_id, {"OPC 53 Grade Cement": 1000, "M-Sand": 500}),
        )
        assert a_rev.status_code == 200, a_rev.text
        a_rev_data = a_rev.json()
        assert a_rev_data["quote_id"] != a_first_id

        # Vendor B submits an incomplete quote (missing M-Sand) that is cheapest but not awardable.
        b_inc = client.post(
            "/api/v1/procurement/quotes",
            json=quote_payload(vendor_b_id, {"OPC 53 Grade Cement": 100}, include={"OPC 53 Grade Cement"}),
        )
        assert b_inc.status_code == 200, b_inc.text

        cmp_resp = client.get(f"/api/v1/procurement/quotes/compare/{rfq_id}", headers=builder_h)
        assert cmp_resp.status_code == 200, cmp_resp.text
        cmp_data = cmp_resp.json()
        by_id = {row["quote_id"]: row for row in cmp_data["comparison_matrix"]}
        assert by_id[a_first_id]["is_superseded"] is True
        assert by_id[a_first_id]["can_award"] is False
        assert by_id[a_rev_data["quote_id"]]["is_latest_revision"] is True
        assert by_id[a_rev_data["quote_id"]]["can_award"] is True
        assert by_id[b_inc.json()["quote_id"]]["is_comparable"] is False
        assert cmp_data["recommendation"]["recommended_quote_id"] == a_rev_data["quote_id"]

        # Old revision cannot be awarded; latest revision awards and issues PO.
        old_award = client.post(
            f"/api/v1/procurement/quotes/{a_first_id}/award",
            json={"notes": "Old revision"},
            headers=builder_h,
        )
        assert old_award.status_code == 400, old_award.text
        award = client.post(
            f"/api/v1/procurement/quotes/{a_rev_data['quote_id']}/award",
            json={"notes": "Stage10 E2E award"},
            headers=builder_h,
        )
        assert award.status_code == 200, award.text
        award_data = award.json()
        assert award_data["status"] == "success"
        assert award_data["vendor_id"] == vendor_a_id
        assert award_data["po_id"]
        vn = award_data.get("vendor_notification")
        assert vn is None or vn.get("status") != "delivered"

        # Admin dashboard observes the integration and can contain it.
        cfg = client.get("/api/v1/integrations/config", headers=builder_h)
        assert cfg.status_code == 200
        intg_id = cfg.json()["integration"]["id"]
        overview = client.get(f"/api/v1/admin/integrations?org_id={cfg.json()['integration']['org_id']}", headers=admin_h)
        assert overview.status_code == 200, overview.text
        row = next((r for r in overview.json()["integrations"] if r["integration_id"] == intg_id), None)
        assert row is not None
        assert row["credentials"]["active_count"] >= 1
        assert row["webhook"]["configured"] is True
        assert row["deliveries"]["total_count"] >= 1

        disable = client.post(
            f"/api/v1/admin/integrations/{intg_id}/disable",
            json={"reason": "stage10 containment check"},
            headers=admin_h,
        )
        assert disable.status_code == 200, disable.text
        blocked = client.get("/api/v1/integrations/purchase-orders", headers=api_headers)
        assert blocked.status_code == 403
        enable = client.post(f"/api/v1/admin/integrations/{intg_id}/enable", headers=admin_h)
        assert enable.status_code == 200, enable.text
        assert client.get("/api/v1/integrations/purchase-orders", headers=api_headers).status_code == 200


if __name__ == "__main__":
    pytest.main([__file__, "-v", "-s"])
