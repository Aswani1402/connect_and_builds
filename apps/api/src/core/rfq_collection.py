"""Persist issue / comparison timestamps separately from submission cutoff."""
from datetime import datetime, time, timedelta, timezone
from math import ceil

from fastapi import HTTPException
from apps.api.src.core.webhooks import resolve_comparison_window_minutes
from packages.db.models import Integration

IST = timezone(timedelta(hours=5, minutes=30))


def utc_dt(value):
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def rfq_submission_closes_at(rfq):
    exact = getattr(rfq, "submission_closes_at", None)
    if exact is not None:
        return utc_dt(exact)
    legacy = getattr(rfq, "submission_deadline", None)
    if legacy is not None:
        if isinstance(legacy, datetime):
            legacy = legacy.date()
        return datetime.combine(legacy + timedelta(days=1), time.min, tzinfo=timezone.utc)
    issued = utc_dt(getattr(rfq, "created_at", None))
    return issued + timedelta(days=1) if issued else None


def new_rfq_invitation_expires_at(rfq):
    # Preserve the existing 30-day default on new independent invitations, but
    # a legitimate longer quotation window must not be cut short by that default.
    default = datetime.now(timezone.utc) + timedelta(days=30)
    cutoff = rfq_submission_closes_at(rfq) if rfq else None
    return max(default, cutoff) if cutoff is not None else default


def invitation_ttl_seconds(inv):
    expiry = utc_dt(getattr(inv, "token_expires_at", None))
    return max(0, ceil((expiry - datetime.now(timezone.utc)).total_seconds())) if expiry else 30 * 86400


def resolve_submission_closes_at(
    *, submission_hours=None, submission_closes_at=None, submission_deadline=None,
    delivery_date=None, issued=None,
):
    issued = utc_dt(issued or datetime.now(timezone.utc))
    choices = sum(x is not None for x in (submission_hours, submission_closes_at, submission_deadline))
    if choices > 1:
        raise HTTPException(422, "Choose only one quotation closing time (24/48 hours, custom timestamp or legacy date).")
    if submission_deadline is not None:
        deadline = datetime.combine(submission_deadline + timedelta(days=1), time.min, tzinfo=timezone.utc)
    else:
        cap = datetime.combine(delivery_date + timedelta(days=1), time.min, tzinfo=IST) if delivery_date else datetime.max.replace(tzinfo=timezone.utc)
        if submission_closes_at is not None:
            if submission_closes_at.tzinfo is None:
                raise HTTPException(422, "Custom closing time must include its timezone.")
            deadline = utc_dt(submission_closes_at)
            if deadline > cap:
                raise HTTPException(422, "Quotation closing time must be on or before the required delivery date.")
        else:
            hours = 24 if submission_hours is None else submission_hours
            if hours not in (24, 48):
                raise HTTPException(422, "Choose 24 or 48 hours, or enter a custom closing time.")
            deadline = issued + timedelta(hours=hours)
            if hours == 48 and deadline > cap:
                raise HTTPException(422, "48 hours exceeds the required delivery date. Choose 24 hours or a custom closing time.")
            deadline = min(deadline, cap)
    if deadline <= issued:
        raise HTTPException(422, "Quotation closing time must be in the future. Check the required delivery date.")
    return deadline.astimezone(timezone.utc)


def issue_collection(db, requirement, override=None, **submission):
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
        "submission_closes_at": resolve_submission_closes_at(
            **submission, delivery_date=getattr(requirement, "delivery_date", None), issued=issued
        ),
    }


def collection_fields(rfq):
    def iso(value):
        dt = utc_dt(value)
        return dt.isoformat() if dt is not None else None

    return {
        "collection_started_at": iso(rfq.created_at) if rfq.collection_deadline else None,
        "collection_deadline": iso(rfq.collection_deadline),
        "collection_original_deadline": iso(rfq.collection_original_deadline),
        "submission_closes_at": iso(rfq_submission_closes_at(rfq)),
    }
