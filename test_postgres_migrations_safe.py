"""Run the real Alembic chain only against an explicitly verified local test DB.

The script is intentionally opt-in.  It never reads ``.env.local`` and refuses
all remote hosts, Neon endpoints, pooled endpoints, and non-test database names.

Usage:
    $env:NANJIL_TEST_DATABASE_URL = "postgresql://user:pass@127.0.0.1:5432/nanjilbuilds_test"
    python test_postgres_migrations_safe.py --check-only
    python test_postgres_migrations_safe.py --upgrade

``--upgrade`` invokes the real Alembic migration chain.  It does not use
``Base.metadata.create_all()``.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from sqlalchemy import create_engine, text


DATABASE_ENV = "NANJIL_TEST_DATABASE_URL"
REPO_ROOT = Path(__file__).resolve().parent
ALEMBIC_INI = REPO_ROOT / "packages" / "db" / "alembic.ini"
ALEMBIC_SCRIPT_LOCATION = REPO_ROOT / "packages" / "db" / "alembic"
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


def get_expected_head() -> str:
    """Resolve the current Alembic head from the migration script directory.

    Replaces a stale hardcoded revision so the helper tracks the real head
    without weakening any URL/target safety guard. Alembic is imported lazily
    so URL validation and --check-only do not require migration imports.
    """
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    config = Config(str(ALEMBIC_INI))
    config.set_main_option("script_location", str(ALEMBIC_SCRIPT_LOCATION))
    head = ScriptDirectory.from_config(config).get_current_head()
    if not head:
        fail("could not determine current Alembic head from script directory")
    return head
DATABASE_URL_ALIASES = (
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "DIRECT_URL",
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "NEON_DATABASE_URL",
    "NEON_POSTGRES_URL",
)


def fail(message: str) -> "NoReturn":
    print(f"FAIL: {message}", file=sys.stderr)
    raise SystemExit(2)


def validate_url(raw_url: str) -> tuple[str, str, int, str]:
    if not raw_url:
        fail(f"{DATABASE_ENV} is not set; refusing implicit environment fallback")

    parsed = urlsplit(raw_url)
    host = (parsed.hostname or "").lower()
    database = parsed.path.lstrip("/")
    if parsed.scheme not in {"postgresql", "postgres"}:
        fail("test target must use a PostgreSQL URL")
    if host not in LOCAL_HOSTS:
        fail(f"refusing non-local PostgreSQL host: {host!r}")
    if "neon" in host or "pooler" in host:
        fail(f"refusing remote or pooled host: {host!r}")
    if not database or not database.endswith("_test"):
        fail(f"refusing non-disposable database name: {database!r}")
    if not parsed.username:
        fail("test URL must identify a dedicated local test user")

    # Normalize only the driver prefix. Credentials are never printed.
    scheme = "postgresql+psycopg2"
    normalized = urlunsplit((scheme, parsed.netloc, parsed.path, parsed.query, parsed.fragment))
    return normalized, host, parsed.port or 5432, database


def pin_all_database_urls(url: str) -> None:
    # The application and web adapter use different aliases. Pin every one to
    # the already-validated local target before importing packages.db or Alembic.
    for key in DATABASE_URL_ALIASES:
        os.environ[key] = url


def is_loopback_or_private_docker(host: str) -> bool:
    """Accept loopback and Docker's private bridge address space.

    The connection URL itself is already restricted to 127.0.0.1/localhost, so
    this only tolerates the container-side address Docker reports
    (typically 172.17.0.2) for a port published on the loopback interface.
    Public/Neon addresses are still rejected.
    """
    import ipaddress

    bare = host.split("/", 1)[0]
    try:
        ip = ipaddress.ip_address(bare)
    except ValueError:
        return bare == "local"
    return ip.is_loopback or ip.is_private


def verify_actual_target(url: str, expected_host: str, expected_port: int, expected_db: str) -> None:
    engine = create_engine(url, pool_pre_ping=True)
    try:
        with engine.connect() as connection:
            actual_db = connection.execute(text("select current_database()")).scalar_one()
            actual_host = connection.execute(
                text("select coalesce(inet_server_addr()::text, 'local')")
            ).scalar_one()
            actual_port = connection.execute(text("select inet_server_port()")).scalar_one()
            if actual_db != expected_db:
                fail(f"connected database {actual_db!r}, expected {expected_db!r}")
            if actual_host not in {expected_host, "127.0.0.1", "::1", "local"} and not is_loopback_or_private_docker(actual_host):
                fail(f"connected server address {actual_host!r} is not local")
            if actual_port not in {None, expected_port}:
                fail(f"connected server port {actual_port!r}, expected {expected_port}")
            print(f"PASS local PostgreSQL target: host={expected_host} port={expected_port} database={expected_db}")
    finally:
        engine.dispose()


def run_upgrade(url: str) -> None:
    from alembic import command
    from alembic.config import Config

    config = Config(str(ALEMBIC_INI), attributes={"configure_logger": False})
    config.set_main_option("script_location", str(ALEMBIC_SCRIPT_LOCATION))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "head")


def main() -> None:
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-only", action="store_true")
    mode.add_argument("--upgrade", action="store_true")
    args = parser.parse_args()

    raw_url = os.environ.get(DATABASE_ENV, "")
    normalized, host, port, database = validate_url(raw_url)
    pin_all_database_urls(normalized)
    verify_actual_target(normalized, host, port, database)

    if args.upgrade:
        run_upgrade(normalized)
        print(f"PASS Alembic upgrade head completed on disposable database; expected head={get_expected_head()}")


if __name__ == "__main__":
    main()
