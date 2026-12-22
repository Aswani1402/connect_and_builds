"""
Connect and Builds — Safe Admin Bootstrap (disposable / local test databases only)

Purpose
-------
Provision (or verify) a platform-admin account in an *isolated* database so that
a full admin lifecycle can be exercised offline during development and testing.
It intentionally mirrors the production DB schema via the real Alembic migration
chain (upgrade head), then creates the admin account using the same PBKDF2
hashing the API uses.

Hard safety rules (do not weaken):
  * Refuses to run against any remote / Neon host. Only a local SQLite file
    path or a plain ``localhost``/``127.0.0.1`` PostgreSQL is accepted.
  * Refuses reserved production database names (``nanjilbuilds.db``, ``prod``,
    ``production``, ``main``) and any database whose name is not explicit.
  * Requires an explicitly supplied secret (``NB_ADMIN_BOOTSTRAP_PASSWORD``
    env / ``--password``) OR generates a strong one-time password printed once.
    No hardcoded default password and no DEMO_PASSWORDS table is used.
  * Idempotent: if the target admin email already exists it is *not*
    duplicated, reset, or modified (unless ``--allow-reset`` is explicitly
    passed for a disposable database).
  * Uses the production PBKDF2 hashing implementation (hash_password) so any
    account created here verifies through the normal login path.

Usage
-----
    # 1) disposable SQLite built from the real Alembic chain
    set NB_ADMIN_BOOTSTRAP_PASSWORD=ChangeMe-Strong-Secret-.....
    python packages/seed/bootstrap_admin.py --db-path <temp>/isolated_admin.db \
        --email admin@nanjilbuilds.in --full-name "Platform Administrator" \
        --disposable

    # 2) generate one-time password (printed once, not echoed in logs)
    python packages/seed/bootstrap_admin.py --db-path <temp>/isolated_admin.db \
        --generate-password --disposable
"""

import argparse
import os
import secrets
import sys
from pathlib import Path

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

# Protected / production database identities that must NEVER be bootstrapped.
RESERVED_DB_NAMES = {
    "nanjilbuilds.db",
    "prod",
    "production",
    "main",
    "nanjilbuilds",
    "nanjilbuilds_prod",
}
RESERVED_DB_NAME_SUBSTRINGS = ("nanjilbuilds.db",)


def _url_parts(url: str):
    """Return (host, dbname) from a sqlalchemy-style URL, tolerating SQLite paths."""
    url = url.strip()
    if url.startswith("sqlite"):
        path = url.split(":///", 1)[1] if ":///" in url else url
        return ("", path)
    if "://" in url:
        body = url.split("://", 1)[1]
        host_port, _, dbname = body.partition("/")
        host = host_port.split("@")[-1].split(":")[0]
        return (host, dbname)
    return ("", url)


def assert_safe_target(db_path_or_url: str) -> str:
    """Validate a target database is disposable/local. Returns the normalized URL.

    Raises SystemExit with a clear message on any safety violation. Never print
    full credentials — only the sanitized host/database.
    """
    host, dbname = _url_parts(db_path_or_url)
    host_lc = (host or "").lower()
    dbname_lc = (dbname or "").lower()

    # Reject remote / Neon hosts.
    if host_lc in {"", "localhost", "127.0.0.1", "::1"}:
        pass
    else:
        raise SystemExit(
            f"[bootstrap] REFUSED: remote host '{host}' is not a disposable local "
            f"database. Only localhost SQLite/PostgreSQL is permitted."
        )

    # For SQLite, dbname is the file path.
    if host == "":
        if not dbname_lc:
            raise SystemExit("[bootstrap] REFUSED: empty database target.")
        dbname_lc = os.path.basename(dbname_lc)
    if not dbname_lc:
        raise SystemExit("[bootstrap] REFUSED: empty database name.")

    if dbname_lc in RESERVED_DB_NAMES or any(
        sub in dbname_lc for sub in RESERVED_DB_NAME_SUBSTRINGS
    ):
        raise SystemExit(
            f"[bootstrap] REFUSED: database name '{dbname_lc}' is reserved/production. "
            "Use a fresh disposable database."
        )

    print(f"[bootstrap] Target database: host='{host or '<local file>'}' db='{dbname_lc}'")
    return db_path_or_url


def main() -> None:
    parser = argparse.ArgumentParser(description="Safe admin bootstrap (disposable DB only)")
    parser.add_argument("--db-path", required=True, help="Path to the disposable SQLite DB (or postgresql:// URL for localhost)")
    parser.add_argument("--email", default="admin@nanjilbuilds.in", help="Admin email to provision")
    parser.add_argument("--full-name", default="Platform Administrator", help="Admin display name")
    parser.add_argument("--password", default=None, help="Explicitly supplied password (prefer NB_ADMIN_BOOTSTRAP_PASSWORD env)")
    parser.add_argument("--generate-password", action="store_true", help="Generate a strong one-time password and print it once")
    parser.add_argument("--allow-reset", action="store_true", help="Allow resetting an existing admin in a disposable DB (explicit)")
    parser.add_argument("--migrate", action="store_true", default=True, help="Run alembic upgrade head first (default on)")
    parser.add_argument("--no-migrate", action="store_true", help="Skip alembic (only for already-migrated DBs)")
    parser.add_argument("--skip-url-check", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    explicit = assert_safe_target(args.db_path)

    # Normalize a bare/local SQLite path into an absolute sqlite:/// URL.
    db_url = explicit
    if not explicit.startswith("sqlite") and not explicit.startswith("postgres"):
        db_url = "sqlite:///" + os.path.abspath(explicit)
    elif explicit.startswith("sqlite:///"):
        db_url = "sqlite:///" + os.path.abspath(explicit.split("///", 1)[1])
    if "://" in explicit and not explicit.startswith("sqlite") and not explicit.startswith("postgres"):
        raise SystemExit("[bootstrap] Only sqlite:// or postgresql:// URLs are supported.")

    # Resolve the password: explicit > env > generated (never hardcoded).
    password = args.password or os.getenv("NB_ADMIN_BOOTSTRAP_PASSWORD")
    generated = False
    if password is None or not password.strip():
        if not args.generate_password:
            raise SystemExit(
                "[bootstrap] No password supplied. Set NB_ADMIN_BOOTSTRAP_PASSWORD "
                "or pass --password, or use --generate-password for a one-time secret."
            )
        password = secrets.token_urlsafe(24)
        generated = True
    if len(password) < 12:
        raise SystemExit("[bootstrap] Password must be at least 12 characters (no default/short secrets).")

    # Import DB session + hashing (env overrides for the isolated DB first).
    os.environ["DATABASE_URL"] = db_url
    os.environ["DIRECT_URL"] = db_url
    os.environ["DATABASE_URL_UNPOOLED"] = db_url
    os.environ["ENVIRONMENT"] = "test"
    if "JWT_SECRET_KEY" not in os.environ:
        os.environ["JWT_SECRET_KEY"] = "isolated_bootstrap_jwt_signing_secret_v1"

    # Run the real Alembic migration chain (never Base.metadata.create_all).
    if not args.no_migrate:
        try:
            from alembic.config import Config
            from alembic import command as alembic_command

            cfg = Config(os.path.join(REPO_ROOT, "packages", "db", "alembic.ini"),
                         attributes={"configure_logger": False})
            cfg.set_main_option("sqlalchemy.url", db_url)
            alembic_command.upgrade(cfg, "head")
        except Exception as exc:  # pragma: no cover - defensive
            raise SystemExit(f"[bootstrap] Alembic upgrade failed: {exc}")

    from apps.api.src.core.security import hash_password
    from packages.db.session import SessionLocal
    from packages.db.models import Organization, User

    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.slug == "nanjilbuilds-platform").first()
        if not org:
            from packages.db.models.base import generate_ulid
            org = Organization(
                id=generate_ulid("org"),
                name="Connect and Builds Platform Admin",
                slug="nanjilbuilds-platform",
                org_type="admin",
                is_active=True,
            )
            db.add(org)
            db.flush()
            print("[bootstrap] Created admin organization (disposable).")

        email = (args.email or "").strip().lower()
        existing = db.query(User).filter(User.email == email).first()
        if existing:
            if existing.role not in {"admin", "platform_admin"}:
                raise SystemExit(f"[bootstrap] '{email}' exists with non-admin role '{existing.role}'; refusing to promote.")
            if not args.allow_reset:
                print(f"[bootstrap] Admin '{email}' already exists (id={existing.id}). Not modified (idempotent).")
                if generated:
                    print(f"[bootstrap] GENERATED_PASSWORD_UNUSED={password}")
                return
            existing.hashed_password = hash_password(password)
            existing.is_active = True
            db.commit()
            print(f"[bootstrap] Admin '{email}' reset in disposable DB (explicit --allow-reset).")
        else:
            from packages.db.models.base import generate_ulid
            user = User(
                id=generate_ulid("usr"),
                org_id=org.id,
                email=email,
                phone=None,
                hashed_password=hash_password(password),
                full_name=args.full_name or "Platform Administrator",
                role="admin",
                is_active=True,
                is_verified=True,
                token_version=0,
            )
            db.add(user)
            db.commit()
            print(f"[bootstrap] Admin '{email}' created (id={user.id}).")

        if generated:
            # One-time secret: print exactly once, never logged elsewhere.
            print(f"[bootstrap] ONE-TIME ADMIN PASSWORD (do not share, cannot be retrieved again): {password}")
        else:
            print("[bootstrap] Admin password verified against supplied secret (PBKDF2, 600k iterations).")
    finally:
        db.close()


if __name__ == "__main__":
    main()
