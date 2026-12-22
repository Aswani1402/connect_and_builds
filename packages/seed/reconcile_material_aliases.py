"""C2.1 disposable PostgreSQL rehearsal. Never runs as part of the general seed.

Run with python -m packages.seed.reconcile_material_aliases [--apply].
Only an explicit TEST_POSTGRES_DSN for a local nb_test_c21_* clone is accepted.
"""
import argparse
import csv
import os
import re
from pathlib import Path

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from packages.seed.material_aliases import seed_material_aliases

DOCS = Path(__file__).resolve().parents[2] / "docs"


def check_destination(url):
    if (url.drivername not in {"postgresql", "postgresql+psycopg2"}
            or url.host != "127.0.0.1" or url.port != 5432 or url.query
            or not re.fullmatch(r"nb_test_c21_[a-z0-9]+", url.database or "")):
        raise ValueError("Expected a disposable loopback C2.1 PostgreSQL database")


def local_engine():
    url = make_url(os.environ["TEST_POSTGRES_DSN"])
    check_destination(url)
    return create_engine(url, connect_args={"host": "127.0.0.1", "port": 5432,
                                           "options": "-c search_path=public"})


def read_csv(path):
    with (DOCS / path).open(encoding="utf-8-sig", newline="") as file:
        return list(csv.DictReader(file))


def reconcile(db):
    bind = db.get_bind()
    check_destination(bind.url)
    name = db.scalar(text("SELECT current_database()"))
    if name != bind.url.database:
        raise ValueError("Unverified C2.1 clone")
    expected = {(r["db_id"], r["name"], r["category_id"], r["subcategory_id"])
                for r in read_csv("catalogue-c1/database-materials.csv")}
    db.execute(text("LOCK TABLE materials IN SHARE MODE"))
    actual = set(db.execute(text("SELECT id, name, category_id, subcategory_id FROM materials")))
    if len(expected) != 6319 or actual != expected:
        raise ValueError("Material identities differ from C1. Review required.")

    # Keep original alias IDs, foreign keys, timestamps and unique index. The
    # updatable view presents the original six columns to every existing reader.
    if not db.scalar(text("SELECT to_regclass('public.material_alias_records')")):
        db.execute(text("ALTER TABLE material_aliases RENAME TO material_alias_records"))
        db.execute(text("ALTER TABLE material_alias_records ADD COLUMN hold_reason text"))
        db.execute(text("""
            CREATE VIEW material_aliases WITH (security_invoker=true) AS
            SELECT id, material_id, alias_name, locale, created_at, updated_at
              FROM material_alias_records WHERE hold_reason IS NULL
            WITH LOCAL CHECK OPTION
        """))
    db.execute(text("LOCK TABLE material_alias_records IN SHARE ROW EXCLUSIVE MODE"))
    held = read_csv("catalogue-c21/alias-review.csv")
    records = {row.id: row for row in db.execute(text("""
        SELECT id, material_id, alias_name, locale, hold_reason FROM material_alias_records
    """))}
    changes = []
    for row in held:
        old = records.get(row["alias_id"])
        if (not old or (old.material_id, old.alias_name, old.locale) !=
                (row["material_id"], row["alias_name"], row["locale"])
                or old.hold_reason not in (None, row["reason"])):
            raise ValueError(f"Legacy alias changed. Review {row['alias_id']}")
        if old.hold_reason is None:
            changes.append(row)
    if changes:
        db.execute(text("""
            UPDATE material_alias_records SET hold_reason = :reason
            WHERE id = :alias_id AND material_id = :material_id
              AND alias_name = :alias_name AND hold_reason IS NULL
        """), changes)
    added = seed_material_aliases(db)
    duplicates = db.scalar(text("""
        SELECT count(*) FROM (
            SELECT material_id, lower(trim(regexp_replace(alias_name, '[[:space:]]+', ' ', 'g')))
              FROM material_aliases GROUP BY 1, 2 HAVING count(*) > 1
        ) d
    """))
    if duplicates:
        raise ValueError("Duplicate material aliases need review")
    return {"held": len(changes), "added": added,
            "active": db.scalar(text("SELECT count(*) FROM material_aliases"))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    with Session(local_engine()) as db:
        report = reconcile(db)
        if args.apply:
            db.commit()
        else:
            db.rollback()
        print("Applied" if args.apply else "Rolled back dry run", report)


if __name__ == "__main__":
    main()
