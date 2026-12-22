"""Persist a single issue instant and the configured quotation window."""
from datetime import datetime, timedelta, timezone

from apps.api.src.core.webhooks import resolve_comparison_window_minutes
from packages.db.models import Integration


def issue_collection(db, requirement, override=None):
    minutes = override
    if minutes is None:
        query = db.query(Integration).filter(
            Integration.org_id == requirement.org_id, Integration.is_enabled.is_(True)
        )
        if requirement.integration_id:
            query = query.filter(Integration.id == requirement.integration_id)
        config = query.order_by(Integration.created_at, Integration.id).first()
        minutes = resolve_comparison_window_minutes(config)

    # RFQs are issued open on insert. Use the same instant for all three
    # columns, including on SQLite, which drops the timezone on reload.
    issued = datetime.now(timezone.utc)
    deadline = issued + timedelta(minutes=minutes)
    return {
        "created_at": issued.replace(tzinfo=None),
        "collection_deadline": deadline,
        "collection_original_deadline": deadline,
    }


def collection_fields(rfq):
    def utc(value):
        if value is None:
            return None
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat()

    return {
        "collection_started_at": utc(rfq.created_at) if rfq.collection_deadline else None,
        "collection_deadline": utc(rfq.collection_deadline),
        "collection_original_deadline": utc(rfq.collection_original_deadline),
    }
