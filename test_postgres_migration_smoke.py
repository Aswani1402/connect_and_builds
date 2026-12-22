"""Disposable-PostgreSQL migration + schema smoke test for Task 13.

Safety: refuses to run unless DATABASE_URL points at localhost/127.0.0.1 and the
database name ends with ``_test``. It only ever touches the disposable local
container `nanjilbuilds-pg-test` (``nanjilbuilds_test``); production Neon is
never contacted.

Run:
    $env:NANJIL_TEST_DATABASE_URL="postgresql://nb_test_user:...@127.0.0.1:5432/nanjilbuilds_test"
    python test_postgres_migration_smoke.py
"""

import os
import sys

from sqlalchemy import create_engine, text

from test_postgres_migrations_safe import (
    DATABASE_ENV,
    get_expected_head,
    pin_all_database_urls,
    validate_url,
    verify_actual_target,
)

REQUIRED_TABLES = {
    "whatsapp_consents",
    "whatsapp_otps",
    "whatsapp_templates",
    "whatsapp_messages",
    "password_reset_tokens",
    "admin_2fa_challenges",
    "vendor_contact_enquiries",
    "purchase_order_approvals",
    "purchase_order_revisions",
    "vendor_services",
    "vendor_materials",
}

REQUIRED_COLUMNS = {
    "users": {"token_version"},
    "organizations": {"auto_approve_under_paise", "second_approval_above_paise"},
    "purchase_orders": {"approval_status", "required_approvals", "revision"},
    "vendors": {"trust_level"},
    "vendor_materials": {"reviewed_by", "reviewed_at", "reviewer_notes", "rejection_reason"},
    "vendor_services": {"reviewed_by", "reviewed_at", "reviewer_notes", "rejection_reason"},
}

REQUIRED_INDEXES = {
    "ix_vendors_trust_level",
    "uq_po_approval_user",
    "uq_po_revision_number",
}


def fail(message: str) -> None:
    print(f"FAIL: {message}")
    sys.exit(1)


def main() -> None:
    raw_url = os.getenv(DATABASE_ENV, "")
    url, host, port, db_name = validate_url(raw_url)
    pin_all_database_urls(url)
    verify_actual_target(url, host, port, db_name)

    expected_head = get_expected_head()
    engine = create_engine(url, pool_pre_ping=True)
    try:
        with engine.begin() as conn:
            version = conn.execute(text("select version_num from alembic_version")).scalar()
            if version != expected_head:
                fail(f"alembic head is {version!r}, expected {expected_head!r}")
            print(f"PASS alembic head = {version}")

            tables = {
                row[0]
                for row in conn.execute(
                    text(
                        "select table_name from information_schema.tables "
                        "where table_schema = 'public'"
                    )
                )
            }
            missing = REQUIRED_TABLES - tables
            if missing:
                fail(f"missing tables: {sorted(missing)}")
            print(f"PASS required tables present ({len(REQUIRED_TABLES)} checked)")

            for table, expected in REQUIRED_COLUMNS.items():
                cols = {
                    row[0]
                    for row in conn.execute(
                        text(
                            "select column_name from information_schema.columns "
                            "where table_schema = 'public' and table_name = :t"
                        ),
                        {"t": table},
                    )
                }
                missing_cols = expected - cols
                if missing_cols:
                    fail(f"{table} missing columns: {sorted(missing_cols)}")
            print("PASS required columns present")

            indexes = {
                row[0]
                for row in conn.execute(
                    text("select indexname from pg_indexes where schemaname = 'public'")
                )
            }
            missing_idx = REQUIRED_INDEXES - indexes
            if missing_idx:
                fail(f"missing indexes: {sorted(missing_idx)}")
            print("PASS required indexes present")

        # Exercise defaults and write paths inside a rolled-back transaction so the
        # disposable data set is never mutated.
        with engine.connect() as conn:
            trans = conn.begin()
            try:
                conn.execute(
                    text(
                        "insert into organizations "
                        "(id, name, slug, org_type, is_active, created_at, updated_at) "
                        "values ('org_pg_smoke', 'PG Smoke', 'pg-smoke', 'builder', true, now(), now())"
                    )
                )
                org = conn.execute(
                    text(
                        "select auto_approve_under_paise, second_approval_above_paise "
                        "from organizations where id = 'org_pg_smoke'"
                    )
                ).one()
                assert org[0] == 5_000_000, org
                assert org[1] == 50_000_000, org

                conn.execute(
                    text(
                        "insert into vendors "
                        "(id, name, phone, town, pincode, district, state, "
                        " verification_status, is_verified, whatsapp_opt_in, created_at, updated_at) "
                        "values ('vnd_pg_smoke', 'PG Smoke Vendor', '9842100009', 'Nagercoil', "
                        "        '629001', 'Kanyakumari', 'Tamil Nadu', 'verified', true, false, now(), now())"
                    )
                )
                trust = conn.execute(
                    text("select trust_level from vendors where id = 'vnd_pg_smoke'")
                ).scalar()
                assert trust == "unverified", trust

                conn.execute(
                    text(
                        "update vendors set trust_level = 'preferred' where id = 'vnd_pg_smoke'"
                    )
                )
                trust = conn.execute(
                    text("select trust_level from vendors where id = 'vnd_pg_smoke'")
                ).scalar()
                assert trust == "preferred", trust
                print("PASS organisation approval defaults and vendor trust-level write path")
            finally:
                trans.rollback()

            leftover = conn.execute(
                text("select count(*) from vendors where id = 'vnd_pg_smoke'")
            ).scalar()
            assert leftover == 0, "smoke rows leaked"
            print("PASS transactional rollback left no smoke rows behind")

        print("\nALL DISPOSABLE POSTGRESQL MIGRATION SMOKE CHECKS PASSED")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
