"""Prepare an insert-only PostgreSQL import from a reviewed vendor workbook.

Usage: python scripts/import_reviewed_vendor_directory.py workbook.xlsx --output import.sql
Default output rehearses and rolls back. --publish writes a committing script only
for a separately confirmed deployment target. Requires openpyxl; no DB secrets.
Keep generated SQL and workbook out of public Git (business contact data).
"""
import argparse
import hashlib
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from openpyxl import load_workbook

PRIORITY = "Priority contact candidate - unverified"
BATCH = "directory_research_20261230"
HEAD = "0051_short_rfq_links"


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def normalize_name(name):
    return re.sub(r"[^a-z0-9]", "", name.lower())


def read_rows(path):
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        rows = iter(workbook["Reviewed master"].values)
        header = next(rows)
        output, held = [], 0
        for values in rows:
            row = dict(zip(header, values))
            if not row.get("Vendor"):
                continue
            if row.get("Review priority") != PRIORITY:
                held += 1
                continue
            def field(key):
                return str(row.get(key) or "").strip()
            name, address, pin, phone = map(field, ["Vendor", "Published address/locality", "Published PIN", "Published contact"])
            products, source = map(field, ["Products/services", "Source URL"])
            area = field("Postal state / district").split(" / ", 1)
            if len(area) != 2 or area[0] not in ("Tamil Nadu", "Kerala"):
                raise ValueError(f"Row {row.get('#')}: unclear postal geography")
            state, district = area
            # District is an honest fallback when the source gives no explicit town field.
            # The original published address remains searchable; no invented street or PIN.
            town = district
            if not (name and address and products and normalize_name(name) and re.fullmatch(r"[1-9]\d{5}", pin)
                    and len(name) <= 255 and len(phone) <= 100 and len(source) <= 500
                    and urlsplit(source).scheme == "https" and urlsplit(source).hostname
                    and re.fullmatch(r"\d{10,11}(;\d{10,11})*", phone)):
                raise ValueError(f"Row {row.get('#')}: invalid publishable data; review before retry")
            if row.get("Phone confirmed?") != "No":
                raise ValueError(f"Row {row.get('#')}: unexpected phone confirmation flag")
            stamp = int(datetime(2026, 12, 30, tzinfo=timezone.utc).timestamp() * 1000)
            key = hashlib.sha256(f"{normalize_name(name)}|{pin}|{phone}".encode()).hexdigest()[:12]
            output.append((f"vnd_{stamp:012x}{key}", name, phone, address, town, pin, district, state, products, source))
        if not output:
            raise ValueError("No priority rows found")
        return output, held
    finally:
        workbook.close()


def build_sql(rows, publish=False, expected_db="neondb"):
    values = ",\n".join("(" + ",".join(map(literal, row)) + ")" for row in rows)
    mode = "COMMIT" if publish else "ROLLBACK"
    return f'''-- {BATCH}; {len(rows)} priority rows. {mode} mode.
-- Select the verified Neon production/rehearsal branch explicitly before running.
-- All existing rows are preserved. No auto-verification, opt-in, or catalogue claims.
BEGIN;
SET LOCAL standard_conforming_strings = on;
SET LOCAL lock_timeout = '10s';
DO $$ BEGIN
  IF current_database() <> {literal(expected_db)} THEN RAISE EXCEPTION 'Wrong database'; END IF;
  IF (SELECT count(*) FROM alembic_version) <> 1 OR NOT EXISTS (
    SELECT 1 FROM alembic_version WHERE version_num = {literal(HEAD)}
  ) THEN RAISE EXCEPTION 'Unexpected migration head'; END IF;
END $$;
LOCK TABLE vendors IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE cb_before ON COMMIT DROP AS SELECT id, to_jsonb(v) AS snapshot FROM vendors v;
CREATE TEMP TABLE cb_stage (
 id text, name text, phone text, address text, town text, pincode text,
 district text, state text, products_summary text, source_url text
) ON COMMIT DROP;
INSERT INTO cb_stage VALUES
{values};
CREATE TEMP TABLE cb_keys ON COMMIT DROP AS
SELECT *, regexp_replace(lower(name),'[^a-z0-9]','','g') AS nk,
 ARRAY(SELECT DISTINCT right(regexp_replace(p,'[^0-9]','','g'),10)
       FROM regexp_split_to_table(phone,'[;,/|]') p
       WHERE length(regexp_replace(p,'[^0-9]','','g')) >= 10) AS phones
FROM cb_stage;
CREATE TEMP TABLE cb_existing_keys ON COMMIT DROP AS
SELECT id, regexp_replace(lower(name),'[^a-z0-9]','','g') AS nk,
 ARRAY(SELECT DISTINCT right(regexp_replace(p,'[^0-9]','','g'),10)
       FROM regexp_split_to_table(coalesce(phone,''),'[;,/|]') p
       WHERE length(regexp_replace(p,'[^0-9]','','g')) >= 10) AS phones
FROM vendors;
CREATE TEMP TABLE cb_eligible ON COMMIT DROP AS
SELECT s.* FROM cb_keys s
WHERE cardinality(s.phones)>0
  AND NOT EXISTS (SELECT 1 FROM cb_existing_keys e WHERE e.id=s.id OR e.nk=s.nk OR e.phones && s.phones)
  AND NOT EXISTS (SELECT 1 FROM cb_keys o WHERE o.ctid<>s.ctid AND (o.id=s.id OR o.nk=s.nk OR o.phones && s.phones));
INSERT INTO vendors(id,name,phone,address,raw_town,town,pincode,district,state,products_summary,description,source_url,
 verification_status,trust_level,is_verified,whatsapp_opt_in,is_active,is_public_directory,lead_origin,duplicate_review_status,created_at,updated_at)
SELECT id,name,phone,address,town,town,pincode,district,state,products_summary,products_summary,source_url,
 'unverified','unverified',false,false,true,true,{literal(BATCH)},'none',now(),now()
FROM cb_eligible;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM cb_before b LEFT JOIN vendors v USING(id) WHERE v.id IS NULL OR to_jsonb(v) IS DISTINCT FROM b.snapshot) THEN
   RAISE EXCEPTION 'Existing vendor changed; rolling back';
 END IF;
 IF (SELECT count(*) FROM vendors) <> (SELECT count(*) FROM cb_before)+(SELECT count(*) FROM cb_eligible) THEN
   RAISE EXCEPTION 'Unexpected row count; rolling back';
 END IF;
 IF EXISTS (SELECT 1 FROM cb_eligible e JOIN vendors v USING(id) WHERE v.is_verified OR v.verification_status <> 'unverified' OR v.whatsapp_opt_in OR NOT v.is_public_directory OR NOT v.is_active) THEN
   RAISE EXCEPTION 'New vendor verification/consent/public flags not safe';
 END IF;
END $$;
SELECT (SELECT count(*) FROM cb_before) AS existing_preserved,
       (SELECT count(*) FROM cb_stage) AS staged,
       (SELECT count(*) FROM cb_eligible) AS new_public,
       (SELECT count(*) FROM cb_stage)-(SELECT count(*) FROM cb_eligible) AS duplicate_or_conflict_held,
       (SELECT count(*) FROM vendors WHERE is_active AND is_public_directory) AS resulting_public_count,
       {literal(mode)} AS transaction_mode;
{mode};
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--expected-db", default="neondb")
    parser.add_argument("--publish", action="store_true", help="Generate COMMIT instead of ROLLBACK; production target must be checked separately")
    args = parser.parse_args()
    rows, held = read_rows(args.workbook)
    args.output.write_text(build_sql(rows, args.publish, args.expected_db), encoding="utf-8")
    print(f"Prepared {len(rows)} priority rows; {held} review-held; mode={'COMMIT' if args.publish else 'ROLLBACK'}")


if __name__ == "__main__":
    main()
