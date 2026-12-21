"""
conftest.py — NanjilBuilds isolated test environment.

Architecture:
  1. A fresh temporary SQLite file is created (never touches nanjilbuilds.db).
  2. Alembic ``upgrade head`` is run against that file — the REAL migration chain,
     not Base.metadata.create_all().
  3. Seed rows (admin/buyer accounts) are copied from the existing nanjilbuilds.db
     into the test DB so that auth endpoints work.
  4. A shared SQLAlchemy session factory is built against the test DB.
  5. ``app.dependency_overrides[get_db]`` is set so that BOTH the TestClient
     and the _insert_mapping helper use the SAME database session.
  6. client = TestClient(app) is exported for all test modules.
  7. TEST_SESSION is exported so test helpers insert rows through the same
     session the app uses — never a separate file connection.
"""

import atexit
import os
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

# ── paths ────────────────────────────────────────────────────────────────────
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

_TEST_TEMP_DIR = tempfile.TemporaryDirectory(prefix="nb_pytest_isolated_")
_TEST_DB_PATH = os.path.join(_TEST_TEMP_DIR.name, "isolated_tests.db")
_TEST_STORAGE_ROOT = os.path.join(_TEST_TEMP_DIR.name, "private_uploads")
_SEED_DB_PATH = os.path.join(REPO_ROOT, "nanjilbuilds.db")

# Safety: confirm the test DB is disposable before touching anything.
_ISOLATED_DB_URL = f"sqlite:///{_TEST_DB_PATH}"
_resolved_test_db = Path(_TEST_DB_PATH).resolve()
_resolved_seed_db = Path(_SEED_DB_PATH).resolve()
assert _resolved_test_db != _resolved_seed_db, "Test DB must not be the production nanjilbuilds.db"
assert _resolved_test_db.parent == Path(_TEST_TEMP_DIR.name).resolve(), (
    f"Expected test DB inside its disposable temp directory, got: {_resolved_test_db}"
)

# Set every database URL alias before importing packages.db or alembic.env.
# This prevents python-dotenv from supplying a Neon value through a less common
# alias if a test imports the web/database adapter later in the process.
_ISOLATED_DB_ENV_KEYS = (
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "DIRECT_URL",
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "NEON_DATABASE_URL",
    "NEON_POSTGRES_URL",
)
for _db_env_key in _ISOLATED_DB_ENV_KEYS:
    os.environ[_db_env_key] = _ISOLATED_DB_URL

# ── step 1: run the actual alembic migration chain on the fresh test DB ────
# Using alembic's Python API — this is the real migration chain, not a proxy.
from alembic.config import Config
from alembic import command as alembic_command

_alembic_cfg = Config(
    os.path.join(REPO_ROOT, "packages", "db", "alembic.ini"),
    attributes={"configure_logger": False},
)
# Fix script_location to absolute path since alembic.ini is loaded from tests directory
_alembic_cfg.set_main_option("script_location", os.path.join(REPO_ROOT, "packages", "db", "alembic"))
_alembic_cfg.set_main_option("sqlalchemy.url", _ISOLATED_DB_URL)

alembic_command.upgrade(_alembic_cfg, "head")

# Verify key tables were created by the migration chain
_with_seed = sqlite3.connect(_TEST_DB_PATH)
_test_tbls = [r[0] for r in _with_seed.execute(
    'SELECT name FROM sqlite_master WHERE type="table"'
).fetchall()]
_with_seed.close()

print(f"[conftest] tables after alembic: {_test_tbls[:5]} ...")
assert "vendor_materials" in _test_tbls, (
    f"vendor_materials missing after alembic migration. "
    f"Tables present: {_test_tbls}"
)
assert "vendor_services" in _test_tbls, (
    f"vendor_services missing after alembic migration. "
    f"Tables present: {_test_tbls}"
)
for _mapping_table in ("vendor_materials", "vendor_services"):
    _mapping_conn = sqlite3.connect(_TEST_DB_PATH)
    try:
        _mapping_cols = {
            row[1] for row in _mapping_conn.execute(
                f"PRAGMA table_info({_mapping_table})"
            ).fetchall()
        }
    finally:
        _mapping_conn.close()
    assert {"reviewed_by", "reviewed_at", "reviewer_notes", "rejection_reason"} <= _mapping_cols, (
        _mapping_table,
        _mapping_cols,
    )

# ── step 2: copy seed rows into the test DB ─────────────────────────────────
# Only copy into tables that exist in BOTH the old seed and the new migration
# schema.  Skip alembic_version and any table with a schema mismatch.
if os.path.exists(_SEED_DB_PATH):
    _src = sqlite3.connect(_SEED_DB_PATH)
    _dst = sqlite3.connect(_TEST_DB_PATH)
    try:
        _src_tbls = {r[0] for r in _src.execute(
            'SELECT name FROM sqlite_master WHERE type="table"'
        ).fetchall()}
        _dst_tbls = {r[0] for r in _dst.execute(
            'SELECT name FROM sqlite_master WHERE type="table"'
        ).fetchall()}
        for _tbl in _src_tbls & _dst_tbls:
            if _tbl == "alembic_version":
                continue
            try:
                _src_cols = [c[1] for c in _src.execute(f"PRAGMA table_info({_tbl})")]
                _dst_info = _dst.execute(f"PRAGMA table_info({_tbl})").fetchall()
                _dst_cols = [c[1] for c in _dst_info]
                _common = [c for c in _src_cols if c in _dst_cols]
                if not _common:
                    continue
                # Migration 0017 adds users.token_version as a required field,
                # while the legacy seed DB predates that column.  Supply the
                # migration's semantic default when copying into the isolated DB.
                _insert_cols = list(_common)
                _select_exprs = list(_common)
                if _tbl == "users" and "token_version" in _dst_cols and "token_version" not in _common:
                    _insert_cols.append("token_version")
                    _select_exprs.append("0")
                _col_str = ", ".join(_insert_cols)
                _select_str = ", ".join(_select_exprs)
                _dst.execute(f"DELETE FROM {_tbl}")
                _seed_rows = _src.execute(
                    f"SELECT {_select_str} FROM {_tbl}"
                ).fetchall()
                if _seed_rows:
                    _placeholders = ", ".join("?" for _ in _insert_cols)
                    _dst.executemany(
                        f"INSERT INTO {_tbl} ({_col_str}) VALUES ({_placeholders})",
                        _seed_rows,
                    )
            except Exception:
                pass  # Skip tables with schema differences
        _dst.commit()
    finally:
        _src.close()
        _dst.close()
    print(f"[conftest] seed data copied from {_SEED_DB_PATH}")
else:
    # Deterministic disposable fallback for isolated worktrees without the local seed DB.
    # Creates only the minimum users/material records required by existing auth-dependent tests.
    import uuid as _uuid
    from packages.db.session import SessionLocal as _SeedSession
    from packages.db.models import Organization as _Org, User as _User, Category as _Cat, Subcategory as _Sub, Material as _Mat
    from apps.api.src.core.security import hash_password as _hash_password
    _sdb = _SeedSession()
    try:
        def _ensure_org(name, slug, org_type):
            o = _sdb.query(_Org).filter(_Org.slug == slug).first()
            if not o:
                o = _Org(id=f"org_{_uuid.uuid4().hex[:10]}", name=name, slug=slug, org_type=org_type, is_active=True)
                _sdb.add(o); _sdb.flush()
            return o
        admin_org = _ensure_org("Nanjil Builds Admin", "nanjil-admin", "admin")
        buyer_org = _ensure_org("K Builders", "k-builders", "builder")
        def _ensure_user(email, password, full_name, role, org_id, phone=None):
            u = _sdb.query(_User).filter(_User.email == email).first()
            if not u:
                u = _User(id=f"usr_{_uuid.uuid4().hex[:10]}", org_id=org_id, email=email, phone=phone,
                          hashed_password=_hash_password(password), full_name=full_name, role=role,
                          is_active=True, is_verified=True, token_version=0)
                _sdb.add(u); _sdb.flush()
            return u
        _ensure_user("admin@nanjilbuilds.in", "Admin@Nanjil2026", "Platform Admin", "admin", admin_org.id, phone="9000000001")
        _ensure_user("buyer@kbuilders.in", "Buyer@Kbuild2026", "K Builder Buyer", "buyer", buyer_org.id, phone="9000000002")
        cat = _sdb.query(_Cat).filter(_Cat.slug == "cement").first()
        if not cat:
            cat = _Cat(id=f"cat_{_uuid.uuid4().hex[:8]}", name="Cement", slug="cement")
            _sdb.add(cat); _sdb.flush()
        sub = _sdb.query(_Sub).filter(_Sub.slug == "opc").first()
        if not sub:
            sub = _Sub(id=f"sub_{_uuid.uuid4().hex[:8]}", category_id=cat.id, name="OPC", slug="opc")
            _sdb.add(sub); _sdb.flush()
        mat = _sdb.query(_Mat).filter((_Mat.name.ilike("%cement%")) | (_Mat.material_code == "CEM-SEED-001")).first()
        if not mat:
            mat = _Mat(id=f"mat_{_uuid.uuid4().hex[:8]}", category_id=cat.id, subcategory_id=sub.id,
                       name="Cement OPC 43 Grade", material_code="CEM-SEED-001", unit="Bag", is_active=True)
            _sdb.add(mat)
        _sdb.commit()
        print("[conftest] seed DB missing; created minimal deterministic test users/materials")
    finally:
        _sdb.close()

# ── step 3: shared SQLAlchemy session factory ───────────────────────────────
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

_test_engine = create_engine(
    _ISOLATED_DB_URL,
    connect_args={"check_same_thread": False, "timeout": 15},
    echo=False,
)
_test_session_factory = sessionmaker(
    bind=_test_engine, autocommit=False, autoflush=False
)

# Export so test helpers can use the SAME session as the TestClient.
# Usage in tests:
#   from apps.api.tests.conftest import TEST_SESSION
#   with TEST_SESSION() as db:
#       db.add(VendorMaterialMapping(...))
#       db.commit()
TEST_ENGINE = _test_engine
TEST_SESSION = _test_session_factory


# ── step 4: set up overrides BEFORE importing the app ───────────────────────
os.environ["DATABASE_URL"] = _ISOLATED_DB_URL
os.environ["DIRECT_URL"] = _ISOLATED_DB_URL
os.environ["DATABASE_URL_UNPOOLED"] = _ISOLATED_DB_URL
os.environ["ENVIRONMENT"] = "test"
os.environ["UPLOAD_STORAGE_BACKEND"] = "local"
os.environ["UPLOAD_STORAGE_ROOT"] = _TEST_STORAGE_ROOT
os.environ["UPLOAD_STORAGE_SIGNING_SECRET"] = "pytest_private_upload_signing_secret"
os.environ.setdefault("JWT_SECRET_KEY", "pytest_isolated_session_signing_secret")
os.environ.setdefault("SECRET_KEY", os.environ["JWT_SECRET_KEY"])
os.environ.setdefault("RFQ_INVITE_SECRET", "pytest_isolated_rfq_invite_hmac")
os.environ.setdefault("WHATSAPP_APP_SECRET", "pytest_isolated_whatsapp_app_secret")


def _get_test_db():
    """Matches FastAPI's get_db signature; yields the shared test session."""
    db = _test_session_factory()
    try:
        yield db
    finally:
        db.close()


# Import app AFTER all env vars are set and _get_test_db is defined.
from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.session import get_db

app.dependency_overrides[get_db] = _get_test_db
client = TestClient(app)


# ── cleanup ───────────────────────────────────────────────────────────────────
def _cleanup():
    try:
        _test_engine.dispose()
    except Exception:
        pass
    try:
        _TEST_TEMP_DIR.cleanup()
    except OSError:
        pass


def pytest_sessionfinish(session, exitstatus):
    _cleanup()


atexit.register(_cleanup)

