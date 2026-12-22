"""Builder self-service business profile API (Step 3.4).

Authenticated builder tenants read and update their OWN 1:1
``BuilderBusinessProfile``. Authorization is organization-scoped: the owning
organization is resolved server-side from the authenticated session (never from
a path/query/body-supplied org id). Vendor/admin callers are rejected.

Registration creates a profile; legacy builders can explicitly POST one.
GET/PATCH still return 404 for missing profiles instead of silently creating them.
"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from packages.db.session import get_db
from packages.db.models import User, Organization, BuilderBusinessProfile
from apps.api.src.core.security import get_current_user, active_org_for_user
from apps.api.src.modules.auth import (
    _blank_to_none,
    _normalize_gstin,
    PIN_RE,
    BUSINESS_EMAIL_RE,
)

router = APIRouter(prefix="/builders", tags=["Builder Profile"])

# The only business-profile fields a builder may read or write. Identity /
# tenant / auth columns (id, org_id, user_id, role, password, login phone,
# tokens, verification flags) are intentionally absent and cannot be set.
PROFILE_FIELDS = (
    "legal_name",
    "contact_person",
    "business_phone",
    "business_email",
    "whatsapp_number",
    "whatsapp_opt_in",
    "address",
    "town",
    "district",
    "state",
    "pincode",
    "gstin",
)

_BLANKABLE = (
    "legal_name",
    "contact_person",
    "business_phone",
    "whatsapp_number",
    "address",
    "town",
    "district",
    "state",
)


class BuilderProfileUpdate(BaseModel):
    # All optional; PATCH updates only the fields the client actually sent.
    # Extra/protected keys (org_id, id, role, password, phone, ...) are ignored.
    legal_name: Optional[str] = None
    contact_person: Optional[str] = None
    business_phone: Optional[str] = None
    business_email: Optional[str] = None
    whatsapp_number: Optional[str] = None
    whatsapp_opt_in: Optional[bool] = None
    address: Optional[str] = None
    town: Optional[str] = None
    district: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    gstin: Optional[str] = None


def _builder_org(db: Session, user: User) -> Organization:
    """Resolve the active builder organization for the authenticated user.

    Rejects platform admins, vendor/supplier accounts and any non-builder org.
    The org is derived from the token's user -> active membership; no caller
    supplied tenant identifier is trusted.
    """
    if getattr(user, "role", None) == "admin":
        raise HTTPException(status_code=403, detail="Admin accounts do not manage a builder business profile")

    org = active_org_for_user(db, user)
    if org is None:
        org = db.query(Organization).filter(Organization.id == user.org_id).first()

    if org is None or getattr(org, "org_type", None) != "builder":
        raise HTTPException(status_code=403, detail="Only builder accounts can access /builders/me")

    return org


def _get_owned_profile(db: Session, org: Organization) -> BuilderBusinessProfile:
    profile = (
        db.query(BuilderBusinessProfile)
        .filter(BuilderBusinessProfile.org_id == org.id)
        .one_or_none()
    )
    if profile is None:
        # Do NOT auto-create: registration or explicit POST owns creation. A GET/PATCH
        # must never silently insert (which could race / duplicate).
        raise HTTPException(
            status_code=404,
            detail="Builder business profile not found for this organization",
        )
    return profile


def _serialize(profile: BuilderBusinessProfile, org: Organization) -> dict:
    return {
        "id": profile.id,
        "org_id": profile.org_id,
        "legal_name": profile.legal_name,
        "contact_person": profile.contact_person,
        "business_phone": profile.business_phone,
        "business_email": profile.business_email,
        "whatsapp_number": profile.whatsapp_number,
        "whatsapp_opt_in": bool(profile.whatsapp_opt_in),
        "address": profile.address,
        "town": profile.town,
        "district": profile.district,
        "state": profile.state,
        "pincode": profile.pincode,
        "gstin": profile.gstin,
        "organization": {
            "id": org.id,
            "name": org.name,
            "org_type": org.org_type,
        },
        "created_at": profile.created_at.isoformat() if profile.created_at else None,
        "updated_at": profile.updated_at.isoformat() if profile.updated_at else None,
    }


def _normalize_updates(data: dict) -> dict:
    """Apply the same normalization/validation as builder registration."""
    updates: dict = {}

    for key in _BLANKABLE:
        if key in data:
            updates[key] = _blank_to_none(data[key])

    if "business_email" in data:
        email = _blank_to_none(data["business_email"])
        if email:
            email = email.lower()
            if not BUSINESS_EMAIL_RE.match(email):
                raise HTTPException(status_code=400, detail="Invalid business email address.")
        updates["business_email"] = email

    if "pincode" in data:
        pincode = _blank_to_none(data["pincode"])
        if pincode and not PIN_RE.match(pincode):
            raise HTTPException(status_code=400, detail="PIN code must be 6 digits.")
        updates["pincode"] = pincode

    if "gstin" in data:
        # Raises 400 on malformed GSTIN; blank -> None.
        updates["gstin"] = _normalize_gstin(data["gstin"])

    if "whatsapp_opt_in" in data and data["whatsapp_opt_in"] is not None:
        # Explicit value only; PATCH never implicitly enables consent.
        updates["whatsapp_opt_in"] = bool(data["whatsapp_opt_in"])

    return updates


@router.get("/me")
def get_my_builder_profile(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _builder_org(db, user)
    profile = _get_owned_profile(db, org)
    return _serialize(profile, org)


@router.post("/me", status_code=201)
def create_my_builder_profile(
    req: BuilderProfileUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _builder_org(db, user)
    if db.query(BuilderBusinessProfile).filter_by(org_id=org.id).first():
        raise HTTPException(status_code=409, detail="A business profile already exists. Reload the page to edit it.")
    provided = req.model_dump(exclude_unset=True)
    updates = _normalize_updates({k: v for k, v in provided.items() if k in PROFILE_FIELDS})
    profile = BuilderBusinessProfile(org_id=org.id, **updates)
    db.add(profile)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.query(BuilderBusinessProfile).filter_by(org_id=org.id).first():
            raise HTTPException(status_code=409, detail="A business profile already exists. Reload the page to edit it.")
        raise
    db.refresh(profile)
    return _serialize(profile, org)


@router.patch("/me")
def update_my_builder_profile(
    req: BuilderProfileUpdate,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _builder_org(db, user)
    profile = _get_owned_profile(db, org)

    try:
        provided = req.model_dump(exclude_unset=True)
    except AttributeError:  # Pydantic v1
        provided = req.dict(exclude_unset=True)

    # Defense in depth: only known business fields are ever applied.
    data = {k: v for k, v in provided.items() if k in PROFILE_FIELDS}
    updates = _normalize_updates(data)

    for key, value in updates.items():
        setattr(profile, key, value)

    db.commit()
    db.refresh(profile)
    return _serialize(profile, org)
