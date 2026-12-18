"""Bind invitation tokens to invitation records and make inbound procurement writes atomic.

Revision ID: 0024_invitation_integrity
Revises: 0023_api_key_encrypted
Create Date: 2026-12-15 12:00:00.000000

"""
from datetime import datetime, timedelta, timezone
import secrets
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '0024_invitation_integrity'
down_revision: Union[str, None] = '0023_api_key_encrypted'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns(inspector, table: str) -> set[str]:
    if table not in set(inspector.get_table_names()):
        return set()
    return {c['name'] for c in inspector.get_columns(table)}


def _pg_execute(sql: str) -> None:
    if op.get_bind().dialect.name == 'postgresql':
        op.execute(sql)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    is_pg = bind.dialect.name == 'postgresql'

    inv_cols = _columns(inspector, 'rfq_vendor_invitations')
    if inv_cols:
        if 'token_nonce' not in inv_cols:
            op.add_column(
                'rfq_vendor_invitations',
                sa.Column('token_nonce', sa.String(length=128), nullable=True),
            )
        if 'revoked_at' not in inv_cols:
            op.add_column(
                'rfq_vendor_invitations',
                sa.Column('revoked_at', sa.DateTime(timezone=True), nullable=True),
            )
        if 'token_expires_at' not in inv_cols:
            op.add_column(
                'rfq_vendor_invitations',
                sa.Column('token_expires_at', sa.DateTime(timezone=True), nullable=True),
            )
        # Backfill existing rows safely before enforcing NOT NULL/defaults.
        if is_pg:
            op.execute(
                """
                UPDATE rfq_vendor_invitations
                SET token_nonce = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
                WHERE token_nonce IS NULL OR token_nonce = ''
                """
            )
            op.execute(
                """
                UPDATE rfq_vendor_invitations
                SET token_expires_at = coalesce(created_at, now()) + interval '30 days'
                WHERE token_expires_at IS NULL
                """
            )
            op.alter_column(
                'rfq_vendor_invitations',
                'token_nonce',
                existing_type=sa.String(length=128),
                nullable=False,
                server_default=sa.text("replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')"),
            )
            op.alter_column(
                'rfq_vendor_invitations',
                'token_expires_at',
                existing_type=sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.text("now() + interval '30 days'"),
            )
        else:
            for row in bind.execute(
                sa.text(
                    "SELECT id FROM rfq_vendor_invitations "
                    "WHERE token_nonce IS NULL OR token_nonce = ''"
                )
            ).fetchall():
                bind.execute(
                    sa.text("UPDATE rfq_vendor_invitations SET token_nonce = :nonce WHERE id = :id"),
                    {"nonce": secrets.token_hex(32), "id": row[0]},
                )
            for row in bind.execute(
                sa.text(
                    "SELECT id, created_at FROM rfq_vendor_invitations "
                    "WHERE token_expires_at IS NULL"
                )
            ).fetchall():
                created = row[1]
                if isinstance(created, datetime):
                    base = created
                elif created:
                    try:
                        base = datetime.fromisoformat(str(created).replace('Z', '+00:00'))
                    except ValueError:
                        base = datetime.now(timezone.utc)
                else:
                    base = datetime.now(timezone.utc)
                if base.tzinfo is not None:
                    base = base.astimezone(timezone.utc).replace(tzinfo=None)
                expires = (base + timedelta(days=30)).strftime('%Y-%m-%d %H:%M:%S')
                bind.execute(
                    sa.text(
                        "UPDATE rfq_vendor_invitations "
                        "SET token_expires_at = :expires WHERE id = :id"
                    ),
                    {"expires": expires, "id": row[0]},
                )
            with op.batch_alter_table('rfq_vendor_invitations') as batch_op:
                batch_op.alter_column(
                    'token_nonce',
                    existing_type=sa.String(length=128),
                    nullable=False,
                )
                batch_op.alter_column(
                    'token_expires_at',
                    existing_type=sa.DateTime(timezone=True),
                    nullable=False,
                )

    quote_cols = _columns(inspector, 'quotes')
    if quote_cols and 'submission_fingerprint' not in quote_cols:
        op.add_column(
            'quotes',
            sa.Column('submission_fingerprint', sa.String(length=64), nullable=True),
        )

    op.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_quotes_rfq_vendor_fingerprint
        ON quotes (rfq_id, vendor_id, submission_fingerprint)
        WHERE submission_fingerprint IS NOT NULL
          AND lower(coalesce(status, '')) NOT IN ('rejected', 'cancelled', 'withdrawn')
        """
    )
    op.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_quote_line_items_quote_rli
        ON quote_line_items (quote_id, requirement_line_item_id)
        WHERE requirement_line_item_id IS NOT NULL
        """
    )

    _pg_execute(
        r"""
        CREATE OR REPLACE FUNCTION nanjil_inbound_create_requirement(p jsonb)
        RETURNS jsonb
        LANGUAGE plpgsql
        AS $$
        DECLARE
          v_existing record;
          v_existing_ext record;
          v_existing_rfq record;
          v_claim_id text := p->>'claim_id';
          v_integration_id text := p->>'integration_id';
          v_org_id text := p->>'org_id';
          v_idem_key text := p->>'idempotency_key';
          v_builder_ref text := p->>'builder_ref';
          v_project_id text := p->>'project_id';
          v_proj jsonb;
          v_req_id text := p->>'requirement_id';
          v_rfq_id text := p->>'rfq_id';
          v_item jsonb;
          v_ext jsonb;
          v_vendor_id text;
          v_shadow_id text;
          v_prev_vendor text;
          v_invited int := 0;
          v_resp jsonb;
          v_unmapped jsonb;
          v_req record;
          v_rfq record;
          v_project record;
        BEGIN
          INSERT INTO inbound_idempotency_records
            (id, integration_id, org_id, idempotency_key, external_ref, request_hash,
             response_status, response_body, created_at, updated_at)
          VALUES
            (v_claim_id, v_integration_id, v_org_id, v_idem_key, v_builder_ref,
             p->>'request_hash', 102, '{}', now(), now())
          ON CONFLICT (integration_id, idempotency_key) DO NOTHING;

          IF NOT FOUND THEN
            SELECT iir.* INTO v_existing
            FROM inbound_idempotency_records iir
            WHERE iir.integration_id = v_integration_id
              AND iir.idempotency_key = v_idem_key;
            RETURN jsonb_build_object(
              'outcome', 'existing',
              'existing', to_jsonb(v_existing)
            );
          END IF;

          SELECT req.* INTO v_existing_ext
          FROM requirements req
          WHERE req.org_id = v_org_id AND req.external_id = v_builder_ref
          LIMIT 1;
          IF FOUND THEN
            DELETE FROM inbound_idempotency_records WHERE id = v_claim_id;
            SELECT r.* INTO v_existing_rfq
            FROM rfqs r
            WHERE r.requirement_id = v_existing_ext.id
            ORDER BY r.revision DESC
            LIMIT 1;
            RETURN jsonb_build_object(
              'outcome', 'duplicate_ref',
              'requirement_code', v_existing_ext.requirement_code,
              'requirement_id', v_existing_ext.id,
              'rfq_number', v_existing_rfq.rfq_number,
              'rfq_id', v_existing_rfq.id,
              'status', v_existing_ext.status
            );
          END IF;

          IF v_project_id IS NULL OR v_project_id = '' THEN
            v_proj := p->'project';
            IF v_proj IS NULL THEN
              RAISE EXCEPTION 'project payload missing';
            END IF;
            v_project_id := v_proj->>'id';
            INSERT INTO projects
              (id, org_id, name, project_code, site_address, town, pincode,
               budget_paise, status, created_at, updated_at)
            VALUES
              (v_project_id, v_org_id, v_proj->>'name', v_proj->>'project_code',
               coalesce(v_proj->>'site_address', ''), coalesce(v_proj->>'town', ''),
               coalesce(v_proj->>'pincode', ''), 0, 'active', now(), now());
          ELSE
            SELECT pr.* INTO v_project
            FROM projects pr
            WHERE pr.id = v_project_id AND pr.org_id = v_org_id;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'project not found for organisation';
            END IF;
          END IF;

          INSERT INTO requirements
            (id, requirement_code, org_id, project_id, title, source, integration_id,
             external_id, status, delivery_address, delivery_date, created_by, created_at, updated_at)
          VALUES
            (v_req_id, p->>'requirement_code', v_org_id, v_project_id, p->>'title',
             p->>'provider', v_integration_id, v_builder_ref, 'rfq_created',
             p->>'delivery_location', nullif(p->>'delivery_date', '')::date,
             p->>'created_by', now(), now());

          FOR v_item IN
            SELECT value FROM jsonb_array_elements(coalesce(p->'items', '[]'::jsonb))
          LOOP
            INSERT INTO requirement_line_items
              (id, requirement_id, material_id, service_id, material_name, subcategory_name,
               quantity, unit, spec_notes, duration_text, capacity_or_workers, target_price_paise)
            VALUES
              (v_item->>'id', v_req_id, nullif(v_item->>'material_id', ''), nullif(v_item->>'service_id', ''),
               v_item->>'material_name', v_item->>'subcategory_name',
               (v_item->>'quantity')::bigint, v_item->>'unit', nullif(v_item->>'spec_notes', ''),
               nullif(v_item->>'duration_text', ''), nullif(v_item->>'capacity_or_workers', ''),
               CASE WHEN v_item->>'target_price_paise' IS NULL OR v_item->>'target_price_paise' = ''
                    THEN NULL ELSE (v_item->>'target_price_paise')::bigint END);
          END LOOP;

          INSERT INTO rfqs
            (id, org_id, requirement_id, rfq_number, revision, title, status,
             submission_deadline, delivery_address, instructions, comparison_window_minutes,
             created_at, updated_at)
          VALUES
            (v_rfq_id, v_org_id, v_req_id, p->>'rfq_number', 1, p->>'rfq_title', 'open',
             nullif(p->>'submission_deadline', '')::date, p->>'delivery_location', p->>'instructions',
             CASE WHEN p->>'comparison_window_minutes' IS NULL OR p->>'comparison_window_minutes' = ''
                  THEN NULL ELSE (p->>'comparison_window_minutes')::int END,
             now(), now());

          FOR v_item IN
            SELECT value FROM jsonb_array_elements(coalesce(p->'items', '[]'::jsonb))
          LOOP
            INSERT INTO rfq_line_items (id, rfq_id, requirement_line_item_id)
            VALUES (v_item->>'rfq_line_item_id', v_rfq_id, v_item->>'id');
            INSERT INTO active_rfq_line_item_claims (requirement_line_item_id, rfq_id, created_at)
            VALUES (v_item->>'id', v_rfq_id, now())
            ON CONFLICT (requirement_line_item_id) DO NOTHING;
          END LOOP;

          FOR v_item IN
            SELECT value FROM jsonb_array_elements(coalesce(p->'nanjil_vendors', '[]'::jsonb))
          LOOP
            v_vendor_id := NULL;
            SELECT v.id INTO v_vendor_id
            FROM vendors v
            WHERE v.id = v_item->>'vendor_id'
              AND v.is_active = true
              AND v.is_public_directory = true;
            IF v_vendor_id IS NOT NULL THEN
              v_prev_vendor := NULL;
              SELECT inv.vendor_id INTO v_prev_vendor
              FROM rfq_vendor_invitations inv
              WHERE inv.rfq_id = v_rfq_id AND inv.vendor_id = v_vendor_id;
              IF v_prev_vendor IS NULL THEN
                INSERT INTO rfq_vendor_invitations
                  (id, rfq_id, vendor_id, status, created_at, updated_at)
                VALUES
                  (v_item->>'invitation_id', v_rfq_id, v_vendor_id, 'invited', now(), now());
                v_invited := v_invited + 1;
              END IF;
            END IF;
          END LOOP;

          FOR v_ext IN
            SELECT value FROM jsonb_array_elements(coalesce(p->'external_vendors', '[]'::jsonb))
          LOOP
            v_shadow_id := NULL;
            SELECT evr.shadow_vendor_id INTO v_shadow_id
            FROM external_vendor_references evr
            WHERE evr.org_id = v_org_id
              AND evr.external_vendor_ref = v_ext->>'vendor_ref'
            LIMIT 1;
            IF v_shadow_id IS NULL THEN
              v_shadow_id := v_ext->>'shadow_vendor_id';
              INSERT INTO vendors
                (id, org_id, name, phone, contact_person, address, town, pincode, district, state,
                 products_summary, is_verified, verification_status, whatsapp_opt_in, is_active,
                 is_public_directory, lead_origin, duplicate_review_status, created_at, updated_at)
              VALUES
                (v_shadow_id, NULL, v_ext->>'vendor_name',
                 coalesce(nullif(v_ext->>'contact_hint', ''), '0000000000'),
                 v_ext->>'vendor_name', 'Builder External Vendor', '', '', '', 'India',
                 'Builder-supplied external vendor contact', false, 'unverified', false, true,
                 false, 'builder_external', 'clear', now(), now());
              INSERT INTO external_vendor_references
                (id, org_id, integration_id, external_vendor_ref, vendor_name, contact_hint,
                 shadow_vendor_id, created_at, updated_at)
              VALUES
                (v_ext->>'evr_id', v_org_id, v_integration_id, v_ext->>'vendor_ref',
                 v_ext->>'vendor_name', nullif(v_ext->>'contact_hint', ''), v_shadow_id, now(), now());
            END IF;
            IF v_shadow_id IS NOT NULL THEN
              v_prev_vendor := NULL;
              SELECT inv.vendor_id INTO v_prev_vendor
              FROM rfq_vendor_invitations inv
              WHERE inv.rfq_id = v_rfq_id AND inv.vendor_id = v_shadow_id;
              IF v_prev_vendor IS NULL THEN
                INSERT INTO rfq_vendor_invitations
                  (id, rfq_id, vendor_id, status, created_at, updated_at)
                VALUES
                  (v_ext->>'invitation_id', v_rfq_id, v_shadow_id, 'invited', now(), now());
                v_invited := v_invited + 1;
              END IF;
            END IF;
          END LOOP;

          v_unmapped := coalesce(p->'unmapped_fields', '[]'::jsonb);
          v_resp := jsonb_build_object(
            'nanjil_requirement_id', p->>'requirement_code',
            'requirement_id', v_req_id,
            'nanjil_rfq_id', p->>'rfq_number',
            'rfq_id', v_rfq_id,
            'revision', 1,
            'status', 'rfq_created',
            'invited_vendors_count', v_invited,
            'internal_id', v_req_id,
            'external_po_id', p->>'external_po_id',
            'external_builder_reference', v_builder_ref,
            'external_project_id', nullif(p->>'external_project_id', ''),
            'po_number', nullif(p->>'po_number', ''),
            'source_system', p->>'source_system',
            'received_at', p->>'received_at',
            'unmapped_fields', v_unmapped
          );

          INSERT INTO amal_sync_logs
            (id, org_id, external_indent_id, status, requirement_id, request_payload,
             response_payload, error_message, created_at, updated_at)
          VALUES
            (p->>'amal_log_id', v_org_id, left(v_builder_ref, 100), 'processed', v_req_id,
             (p->'raw_payload')::text, v_resp::text,
             CASE WHEN jsonb_array_length(v_unmapped) > 0
                  THEN 'Unmapped fields reported: ' ||
                       (SELECT string_agg(value, ', ') FROM jsonb_array_elements_text(v_unmapped))
                  ELSE NULL END,
             now(), now());

          UPDATE inbound_idempotency_records
          SET external_ref = left(v_builder_ref, 100),
              requirement_id = v_req_id,
              rfq_id = v_rfq_id,
              response_status = 200,
              response_body = v_resp::text,
              updated_at = now()
          WHERE id = v_claim_id;

          INSERT INTO audit_logs
            (id, org_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
          VALUES
            (p->>'audit_id', v_org_id, NULL, 'INTEGRATION_REQUIREMENT_CREATED', 'requirement',
             v_req_id,
             jsonb_build_object(
               'builder_reference', v_builder_ref,
               'rfq_number', p->>'rfq_number',
               'invited', v_invited
             )::text,
             'server', now());

          SELECT r.* INTO v_req FROM requirements r WHERE r.id = v_req_id;
          SELECT r.* INTO v_rfq FROM rfqs r WHERE r.id = v_rfq_id;
          SELECT pr.* INTO v_project FROM projects pr WHERE pr.id = v_project_id;

          RETURN jsonb_build_object(
            'outcome', 'created',
            'response', v_resp,
            'requirement', to_jsonb(v_req),
            'rfq', to_jsonb(v_rfq),
            'project', to_jsonb(v_project),
            'req_title', p->>'title',
            'invited_count', v_invited
          );
        END;
        $$;
        """
    )

    _pg_execute(
        r"""
        CREATE OR REPLACE FUNCTION nanjil_revise_rfq(p jsonb)
        RETURNS jsonb
        LANGUAGE plpgsql
        AS $$
        DECLARE
          v_old record;
          v_req record;
          v_new_rfq record;
          v_item jsonb;
          v_reuse boolean := false;
          v_rl jsonb := coalesce(p->'items', '[]'::jsonb);
          v_rfq_line_ids jsonb := coalesce(p->'rfq_line_item_ids', '[]'::jsonb);
          v_idx int := 0;
          v_rli_id text;
          v_rfl_id text;
          v_old_inv record;
        BEGIN
          SELECT r.* INTO v_old
          FROM rfqs r
          WHERE r.id = p->>'old_rfq_id' AND r.org_id = p->>'org_id'
          FOR UPDATE;
          IF NOT FOUND THEN
            RETURN jsonb_build_object('outcome', 'not_found');
          END IF;
          IF lower(coalesce(v_old.status, '')) IN ('awarded', 'cancelled') THEN
            RETURN jsonb_build_object('outcome', 'invalid_status', 'status', v_old.status);
          END IF;

          SELECT r.* INTO v_req FROM requirements r WHERE r.id = v_old.requirement_id;
          IF NOT FOUND THEN
            RETURN jsonb_build_object('outcome', 'requirement_not_found');
          END IF;

          IF jsonb_array_length(v_rl) > 0 THEN
            FOR v_item IN SELECT value FROM jsonb_array_elements(v_rl) LOOP
              INSERT INTO requirement_line_items
                (id, requirement_id, material_id, service_id, material_name, subcategory_name,
                 quantity, unit, spec_notes)
              VALUES
                (v_item->>'id', v_req.id, nullif(v_item->>'material_id', ''),
                 nullif(v_item->>'service_id', ''), v_item->>'material_name',
                 v_item->>'subcategory_name', (v_item->>'quantity')::bigint,
                 v_item->>'unit', nullif(v_item->>'spec_notes', ''));
            END LOOP;
          ELSE
            v_reuse := true;
          END IF;

          DELETE FROM active_rfq_line_item_claims WHERE rfq_id = v_old.id;
          UPDATE rfqs SET status = 'closed', updated_at = now() WHERE id = v_old.id;

          INSERT INTO rfqs
            (id, org_id, requirement_id, rfq_number, revision, parent_rfq_id, title, status,
             submission_deadline, delivery_address, instructions, comparison_window_minutes,
             created_at, updated_at)
          VALUES
            (p->>'new_rfq_id', p->>'org_id', v_req.id, p->>'rfq_number',
             (p->>'revision')::int, v_old.id, p->>'title', 'open',
             nullif(p->>'submission_deadline', '')::date, p->>'delivery_address',
             p->>'instructions',
             CASE WHEN p->>'comparison_window_minutes' IS NULL OR p->>'comparison_window_minutes' = ''
                  THEN NULL ELSE (p->>'comparison_window_minutes')::int END,
             now(), now())
          RETURNING * INTO v_new_rfq;

          IF v_reuse THEN
            INSERT INTO rfq_line_items (id, rfq_id, requirement_line_item_id)
            SELECT 'rfl_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 28),
                   v_new_rfq.id, rfi.requirement_line_item_id
            FROM rfq_line_items rfi
            WHERE rfi.rfq_id = v_old.id;
            INSERT INTO active_rfq_line_item_claims (requirement_line_item_id, rfq_id, created_at)
            SELECT rfi.requirement_line_item_id, v_new_rfq.id, now()
            FROM rfq_line_items rfi
            WHERE rfi.rfq_id = v_new_rfq.id
            ON CONFLICT (requirement_line_item_id) DO NOTHING;
          ELSE
            v_idx := 0;
            FOR v_item IN SELECT value FROM jsonb_array_elements(v_rl) LOOP
              v_rli_id := v_item->>'id';
              v_rfl_id := coalesce(v_rfq_line_ids ->> v_idx,
                'rfl_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 28));
              INSERT INTO rfq_line_items (id, rfq_id, requirement_line_item_id)
              VALUES (v_rfl_id, v_new_rfq.id, v_rli_id);
              INSERT INTO active_rfq_line_item_claims
                (requirement_line_item_id, rfq_id, created_at)
              VALUES (v_rli_id, v_new_rfq.id, now())
              ON CONFLICT (requirement_line_item_id) DO NOTHING;
              v_idx := v_idx + 1;
            END LOOP;
          END IF;

          FOR v_old_inv IN
            SELECT i.vendor_id, i.status
            FROM rfq_vendor_invitations i
            WHERE i.rfq_id = v_old.id
            FOR UPDATE
          LOOP
            IF lower(coalesce(v_old_inv.status, '')) NOT IN ('declined', 'revoked') THEN
              INSERT INTO rfq_vendor_invitations
                (id, rfq_id, vendor_id, status, created_at, updated_at)
              VALUES
                ('rvi_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 28),
                 v_new_rfq.id, v_old_inv.vendor_id, 'invited', now(), now())
              ON CONFLICT (rfq_id, vendor_id) DO NOTHING;
            END IF;
          END LOOP;

          RETURN jsonb_build_object(
            'outcome', 'revised',
            'rfq', to_jsonb(v_new_rfq),
            'previous_rfq_id', v_old.id,
            'revision', (p->>'revision')::int,
            'requirement', to_jsonb(v_req)
          );
        END;
        $$;
        """
    )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    is_pg = bind.dialect.name == 'postgresql'

    if is_pg:
        op.execute("DROP FUNCTION IF EXISTS nanjil_revise_rfq(jsonb)")
        op.execute("DROP FUNCTION IF EXISTS nanjil_inbound_create_requirement(jsonb)")
    op.execute("DROP INDEX IF EXISTS uq_quote_line_items_quote_rli")
    op.execute("DROP INDEX IF EXISTS uq_quotes_rfq_vendor_fingerprint")

    quote_cols = _columns(inspector, 'quotes')
    if 'submission_fingerprint' in quote_cols:
        if is_pg:
            op.drop_column('quotes', 'submission_fingerprint')
        else:
            with op.batch_alter_table('quotes') as batch_op:
                batch_op.drop_column('submission_fingerprint')

    inv_cols = _columns(inspector, 'rfq_vendor_invitations')
    if inv_cols:
        drop_cols = [col for col in ('token_expires_at', 'revoked_at', 'token_nonce') if col in inv_cols]
        if drop_cols:
            if is_pg:
                for col in drop_cols:
                    op.drop_column('rfq_vendor_invitations', col)
            else:
                with op.batch_alter_table('rfq_vendor_invitations') as batch_op:
                    for col in drop_cols:
                        batch_op.drop_column(col)
