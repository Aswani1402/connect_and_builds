"""Collection timestamps for builder RFQs issued without integration settings."""
import uuid
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from apps.api.src.core.security import create_access_token
from apps.api.src.main import app
from packages.db.models import Organization, Project, RFQ, User
from packages.db.session import SessionLocal


def test_builder_issue_persists_one_hour_across_reads():
    suffix = uuid.uuid4().hex[:12]
    with SessionLocal() as db:
        org = Organization(name="RFQ test", slug=f"issue-{suffix}", org_type="builder")
        db.add(org)
        db.flush()
        user = User(org_id=org.id, email=f"{suffix}@example.test", hashed_password="unused",
                    full_name="Test buyer", role="buyer", is_active=True, is_verified=True)
        project = Project(org_id=org.id, project_code=f"ISSUE-{suffix}", name="RFQ test", site_address="Local site")
        db.add_all([user, project])
        db.commit()
        db.refresh(user)
        project_id = project.id

    token = create_access_token({"sub": user.id, "org_id": user.org_id, "role": user.role, "tv": user.token_version})
    client = TestClient(app, headers={"Authorization": f"Bearer {token}"})
    req = client.post("/api/v1/procurement/requirements", json={
        "project_id": project_id, "title": "Issue window", "delivery_address": "Local site",
        "items": [{"material_name": "Topsoil", "quantity": 2, "unit": "Unit"}],
    })
    assert req.status_code == 200, req.text
    before = datetime.now(timezone.utc)
    submission = (before.date() + timedelta(days=4)).isoformat()
    path = "/api/v1/procurement/rfqs"
    response = client.post(path, json={"requirement_id": req.json()["requirement_id"], "submission_deadline": submission})
    assert response.status_code == 200, response.text
    issued = response.json()
    start = datetime.fromisoformat(issued["collection_started_at"])
    deadline = datetime.fromisoformat(issued["collection_deadline"])
    assert before <= start <= datetime.now(timezone.utc)
    assert deadline - start == timedelta(hours=1)
    assert issued["collection_original_deadline"] == issued["collection_deadline"]
    assert issued["submission_deadline"] == submission

    with SessionLocal() as db:
        saved = db.get(RFQ, issued["rfq_id"])
        assert saved.org_id == user.org_id
        assert saved.created_at.replace(tzinfo=timezone.utc) == start
        assert saved.collection_deadline.replace(tzinfo=timezone.utc) == deadline

    detail = f"{path}/{issued['rfq_id']}"
    listed = next(r for r in client.get(path).json() if r["id"] == issued["rfq_id"])
    for data in [listed, client.get(detail).json(), client.get(detail).json()]:
        for field in ("collection_started_at", "collection_deadline", "collection_original_deadline"):
            assert data[field] == issued[field]
