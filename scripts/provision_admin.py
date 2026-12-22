#!/usr/bin/env python3
"""Secure admin provisioning/reset for Connect & Builds.

Safety:
- No hardcoded password.
- Hidden password input (getpass) and hidden DB URL prompt (no credential in argv).
- Verifies actual connected DB target (host/port/db/user/server addr) and requires explicit confirmation.
- Refuses remote/non-local targets unless --allow-remote is passed.
- Refuses to reset non-admin users or modify non-admin organizations.
- Preserves existing admin organization ownership/identity (does not repoint an existing admin user to a different org).
- Never runs automatically; operator must execute it manually.

Usage (disposable/local example):
  .venv/Scripts/python.exe scripts/provision_admin.py --email admin@example.com --full-name "Platform Admin"
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import os
import secrets
import sys
from urllib.parse import urlsplit

import psycopg2

PBKDF2_ITERATIONS = 600_000


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), PBKDF2_ITERATIONS)
    return f"pbkdf2:sha256:{PBKDF2_ITERATIONS}${salt}${dk.hex()}"


def mask_target(url: str) -> dict:
    p = urlsplit(url)
    return {
        "host": p.hostname or "",
        "port": p.port or "",
        "dbname": (p.path or "").lstrip("/"),
        "user": p.username or "",
        "scheme": p.scheme,
    }


def is_local_host(host: str) -> bool:
    return host in {"127.0.0.1", "localhost", "::1"}


def actual_target(cur) -> dict:
    cur.execute(
        """
        select current_database(), current_user, inet_server_addr()::text, inet_server_port()::text,
               current_setting('server_version', true)
        """
    )
    db, user, addr, port, version = cur.fetchone()
    return {"db": db, "user": user, "server_addr": addr or "(local socket/unknown)", "server_port": port or "", "server_version": version or ""}


def main() -> int:
    ap = argparse.ArgumentParser(description="Provision/reset a Connect & Builds admin account (manual, secure).")
    ap.add_argument("--email", required=True, help="Admin email address.")
    ap.add_argument("--full-name", required=True, help="Admin full name.")
    ap.add_argument("--org-name", default="Nanjil Builds Admin", help="Admin organization name (used only when creating a new admin org).")
    ap.add_argument("--org-slug", default="nanjil-builds-admin", help="Admin organization slug (used only when creating a new admin org).")
    ap.add_argument("--allow-remote", action="store_true", help="Allow a non-local host after explicit confirmation. NEVER use without approval.")
    ap.add_argument("--reset-password", action="store_true", help="Reset password only for an existing ADMIN user.")
    args = ap.parse_args()

    # Do not accept DB credentials via argv. Prompt privately.
    db_url = os.getenv("DATABASE_URL", "").strip()
    if not db_url:
        db_url = getpass.getpass("Target DATABASE_URL (hidden): ").strip()
    if not db_url:
        print("ERROR: DATABASE_URL is required.", file=sys.stderr)
        return 2

    target = mask_target(db_url)
    print("Target (from URL; password hidden):")
    print(f"  scheme={target['scheme']} host={target['host']} port={target['port']} db={target['dbname']} user={target['user']}")

    host = target["host"]
    if not is_local_host(host) and not args.allow_remote:
        print("ERROR: Refusing non-local target without --allow-remote. This script does not run automatically against production.", file=sys.stderr)
        return 2
    if not is_local_host(host):
        print("WARNING: NON-LOCAL TARGET. Ensure you have explicit approval and the correct environment.")

    email = args.email.strip().lower()
    if "@" not in email or " " in email:
        print("ERROR: valid email required.", file=sys.stderr)
        return 2

    pw1 = getpass.getpass("New admin password (hidden): ")
    pw2 = getpass.getpass("Confirm admin password (hidden): ")
    if not pw1 or pw1 != pw2:
        print("ERROR: passwords empty or did not match.", file=sys.stderr)
        return 2
    if len(pw1) < 12:
        print("ERROR: password must be at least 12 characters.", file=sys.stderr)
        return 2

    hashed = hash_password(pw1)
    del pw1, pw2

    conn = psycopg2.connect(db_url)
    conn.autocommit = False
    try:
        with conn.cursor() as cur:
            real = actual_target(cur)
            print("Connected target (verified):")
            print(f"  db={real['db']} user={real['user']} server_addr={real['server_addr']} server_port={real['server_port']} server_version={real['server_version']}")

            expected = real["db"] or target["dbname"] or target["host"]
            confirm = input(f"Type the verified database name to confirm ({expected!r}): ").strip()
            if confirm != expected:
                print("ERROR: Confirmation did not match. Aborted.", file=sys.stderr)
                conn.rollback()
                return 2
            confirm2 = input("Type PROCEED to continue: ").strip()
            if confirm2 != "PROCEED":
                print("ERROR: Confirmation not received. Aborted.", file=sys.stderr)
                conn.rollback()
                return 2

            cur.execute("SELECT id, role, org_id, is_active FROM users WHERE lower(email)=%s LIMIT 1 FOR UPDATE", (email,))
            user = cur.fetchone()

            if user:
                user_id, role, existing_org_id, active = user
                if role != "admin":
                    raise RuntimeError(f"Refusing to modify non-admin user (role={role}).")
                if not args.reset_password:
                    raise RuntimeError("User exists. Re-run with --reset-password to reset password for this existing admin user.")
                cur.execute("SELECT id, org_type, is_active, name FROM organizations WHERE id=%s LIMIT 1 FOR UPDATE", (existing_org_id,))
                org = cur.fetchone()
                if not org:
                    raise RuntimeError("Existing admin user's organization is missing; refusing to guess ownership.")
                if org[1] != "admin":
                    raise RuntimeError(f"Refusing to modify non-admin organization (org_type={org[1]}).")
                # Preserve existing admin org ownership/identity. Only ensure it is active/admin.
                cur.execute("UPDATE organizations SET org_type='admin', is_active=true, updated_at=now() WHERE id=%s", (existing_org_id,))
                cur.execute(
                    """
                    UPDATE users SET full_name=%s, role='admin', is_active=true, is_verified=true,
                           hashed_password=%s, token_version=coalesce(token_version,0)+1, updated_at=now()
                    WHERE id=%s
                    """,
                    (args.full_name, hashed, user_id),
                )
                org_id = existing_org_id
                action = "reset"
            else:
                # Creating a new admin. Reuse existing admin org by slug only if it is already an admin org.
                cur.execute("SELECT id, org_type, is_active, name FROM organizations WHERE slug=%s LIMIT 1 FOR UPDATE", (args.org_slug,))
                org = cur.fetchone()
                if org:
                    if org[1] != "admin":
                        raise RuntimeError(f"Refusing to modify non-admin organization for slug (org_type={org[1]}).")
                    org_id = org[0]
                    cur.execute("UPDATE organizations SET org_type='admin', is_active=true, updated_at=now() WHERE id=%s", (org_id,))
                else:
                    org_id = "org_admin_" + secrets.token_hex(8)
                    cur.execute(
                        """
                        INSERT INTO organizations (id,name,slug,org_type,is_active,created_at,updated_at)
                        VALUES (%s,%s,%s,'admin',true,now(),now())
                        """,
                        (org_id, args.org_name, args.org_slug),
                    )

                user_id = "usr_admin_" + secrets.token_hex(8)
                cur.execute(
                    """
                    INSERT INTO users (id,org_id,email,hashed_password,full_name,role,is_active,is_verified,token_version,created_at,updated_at)
                    VALUES (%s,%s,%s,%s,%s,'admin',true,true,0,now(),now())
                    """,
                    (user_id, org_id, email, hashed, args.full_name),
                )
                action = "created"

        conn.commit()
        print(f"OK: admin {action} for {email} (org_id={org_id}, user_id={user_id}). Password not displayed.")
        print("Verify login at /login/admin on the target environment after approved deployment/DB access.")
        return 0
    except Exception as e:
        conn.rollback()
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
