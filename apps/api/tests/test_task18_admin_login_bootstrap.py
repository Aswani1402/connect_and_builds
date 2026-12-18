"""Task 18 regression tests: admin login root-cause, safe bootstrap, and
email-only identifier enforcement on the isolated test database.

These run against the disposable Alembic-built SQLite DB configured by
conftest.py — never against the protected nanjilbuilds.db or production Neon.
"""

import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.tests.security_test_helpers import registration_payload
from apps.api.src.main import app
from packages.db.session import SessionLocal
from packages.db.models import User, Organization

client = TestClient(app)

ISOLATED_ADMIN_EMAIL = "task18.isolated.admin@nanjilbuilds.in"
ISOLATED_ADMIN_PASSWORD = "Isolated-Admin-Task18-Secret-2026!"


def _bootstrap_isolated_admin(db_session) -> None:
    """Provision an admin account through the same PBKDF2 code path the API uses."""
    from apps.api.src.core.security import hash_password
    from packages.db.models.base import generate_ulid

    org = (
        db_session.query(Organization)
        .filter(Organization.slug == "nanjilbuilds-platform")
        .first()
    )
    if org is None:
        org = Organization(
            id=generate_ulid("org"),
            name="NanjilBuilds Platform Admin",
            slug="nanjilbuilds-platform",
            org_type="admin",
            is_active=True,
        )
        db_session.add(org)
        db_session.flush()

    existing = (
        db_session.query(User)
        .filter(User.email == ISOLATED_ADMIN_EMAIL)
        .first()
    )
    if existing is None:
        user = User(
            id=generate_ulid("usr"),
            org_id=org.id,
            email=ISOLATED_ADMIN_EMAIL,
            phone=None,
            hashed_password=hash_password(ISOLATED_ADMIN_PASSWORD),
            full_name="Task 18 Isolated Admin",
            role="admin",
            is_active=True,
            is_verified=True,
            token_version=0,
        )
        db_session.add(user)
        db_session.commit()


def test_admin_login_root_cause_bare_username_rejected():
    """A bare username (e.g. 'admin') is not a registered email and must not
    be reported as a generic 'incorrect password' failure. It is rejected as
    an authentication failure (401) with an actionable message."""
    resp = client.post(
        "/api/v1/auth/login",
        data={"username": "admin", "password": "anything"},
    )
    assert resp.status_code == 401
    assert "email" in resp.json()["detail"].lower()


def test_admin_login_with_isolated_bootstrapped_account():
    """The safe bootstrap must produce a working admin account on the isolated
    DB, verified end-to-end through the real login + admin overview path."""
    with SessionLocal() as db:
        _bootstrap_isolated_admin(db)

    resp = client.post(
        "/api/v1/auth/login",
        data={"username": ISOLATED_ADMIN_EMAIL, "password": ISOLATED_ADMIN_PASSWORD},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["role"] == "admin"
    assert body["access_token"]

    headers = {"Authorization": f"Bearer {body['access_token']}"}
    overview = client.get("/api/v1/admin/overview", headers=headers)
    assert overview.status_code == 200

    # Wrong password on the same valid email still fails with 401.
    wrong = client.post(
        "/api/v1/auth/login",
        data={"username": ISOLATED_ADMIN_EMAIL, "password": "definitely-wrong"},
    )
    assert wrong.status_code == 401


def test_admin_creation_is_idempotent_and_never_duplicates():
    """Repeated bootstrap runs never duplicate the admin account."""
    with SessionLocal() as db:
        _bootstrap_isolated_admin(db)
        _bootstrap_isolated_admin(db)
        count = (
            db.query(User)
            .filter(User.email == ISOLATED_ADMIN_EMAIL)
            .count()
        )
        assert count == 1


def test_inactive_admin_account_is_rejected_on_login():
    """A deactivated admin account (is_active=False) must be rejected on
    login with the explicit 'deactivated' 400, even with correct credentials."""
    inact_email = "task18.inactive.admin@nanjilbuilds.in"
    inact_pw = "Inactive-Admin-Task18-2026!"
    from packages.db.models.base import generate_ulid
    from apps.api.src.core.security import hash_password

    with SessionLocal() as db:
        org = (
            db.query(Organization)
            .filter(Organization.slug == "nanjilbuilds-platform")
            .first()
        )
        if org is None:
            org = Organization(
                id=generate_ulid("org"),
                name="NanjilBuilds Platform Admin",
                slug="nanjilbuilds-platform",
                org_type="admin",
                is_active=True,
            )
            db.add(org)
            db.flush()
        db.add(
            User(
                id=generate_ulid("usr"),
                org_id=org.id,
                email=inact_email,
                hashed_password=hash_password(inact_pw),
                full_name="Task 18 Inactive Admin",
                role="admin",
                is_active=False,
                is_verified=True,
                token_version=0,
            )
        )
        db.commit()

    resp = client.post(
        "/api/v1/auth/login",
        data={"username": inact_email, "password": inact_pw},
    )
    assert resp.status_code == 400, resp.text
    assert "deactivated" in resp.json()["detail"].lower()


def test_non_admin_cannot_access_admin_endpoints():
    """A builder/buyer token must be denied on admin-only endpoints with 403,
    and a garbage/invalid token with 401."""
    # Register a normal builder account (admin registration is blocked).
    b = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": "task18.nonadmin@nanjilbuilds.in",
            "password": "NonAdmin@2026",
            "full_name": "Task18 Non Admin",
            "phone": "9840000009",
            "org_type": "builder",
        }),
    )
    assert b.status_code == 200, b.text
    b_h = {"Authorization": f"Bearer {b.json()['access_token']}"}

    overview = client.get("/api/v1/admin/overview", headers=b_h)
    assert overview.status_code == 403, overview.text

    garbage = client.get(
        "/api/v1/admin/overview",
        headers={"Authorization": "Bearer not-a-real-token"},
    )
    assert garbage.status_code == 401, garbage.text

    # Token validated against the same signing secret and token_version;
    # a token minted without the correct user linkage is rejected.
    assert client.get(
        "/api/v1/admin/overview",
        headers={"Authorization": "Bearer " + b.json()["access_token"][:-4] + "xxxx"},
    ).status_code == 401


def test_public_admin_registration_is_forbidden():
    """Attempting to self-register as an admin must be refused with 403."""
    resp = client.post(
        "/api/v1/auth/register",
        json={
            "email": "task18.evil.admin@nanjilbuilds.in",
            "password": "EvilAdmin@2026",
            "full_name": "Evil Admin Attempt",
            "phone": "9840000008",
            "org_type": "admin",
        },
    )
    assert resp.status_code == 403
    assert "not permitted" in resp.json()["detail"].lower()

    # Role field squatting (role="admin") is also refused.
    resp2 = client.post(
        "/api/v1/auth/register",
        json={
            "email": "task18.evil.role@nanjilbuilds.in",
            "password": "EvilRole@2026",
            "full_name": "Evil Role Attempt",
            "phone": "9840000007",
            "org_type": "builder",
            "role": "admin",
        },
    )
    assert resp2.status_code == 403


def test_shortcut_admin_admin_has_no_effect():
    """There is no hardcoded admin/admin short-circuit: a bare 'admin'
    identifier and a dedicated 'admin' password never authenticate."""
    resp = client.post(
        "/api/v1/auth/login",
        data={"username": "admin", "password": "admin"},
    )
    assert resp.status_code == 401
    assert "email" in resp.json()["detail"].lower()

    # Even if a user literally had the identifier 'admin', the email-format
    # guard rejects it up front, so no privilege shortcut is possible.
    resp2 = client.post(
        "/api/v1/auth/login",
        data={"username": "Admin", "password": "anything"},
    )
    assert resp2.status_code == 401
