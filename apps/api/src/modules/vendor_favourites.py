from fastapi import APIRouter, Depends, HTTPException, Body
from sqlalchemy.orm import Session
from sqlalchemy import select
from datetime import datetime, timezone
import json

from packages.db.session import get_db
from packages.db.models.vendor import Vendor
from packages.db.models.builder_favourites import BuilderVendorFavourite, VendorPhoneConfirmation
from apps.api.src.core.security import get_current_user
from packages.db.models.auth_org import User

router = APIRouter()


def _normalize_phone(raw: str | None) -> str:
    return "".join(ch for ch in str(raw or "") if ch.isdigit())[-10:]


def _require_builder(user: User):
    role = str(getattr(user, "role", "") or "").lower()
    if role not in {"builder", "buyer", "admin"}:
        raise HTTPException(status_code=403, detail="Builder access required")


@router.get("")
def list_favourites(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _require_builder(user)
    rows = db.execute(
        select(BuilderVendorFavourite, Vendor)
        .join(Vendor, Vendor.id == BuilderVendorFavourite.vendor_id)
        .where(BuilderVendorFavourite.org_id == user.org_id, BuilderVendorFavourite.builder_user_id == user.id, BuilderVendorFavourite.is_favourite == True)
        .order_by(BuilderVendorFavourite.updated_at.desc())
    ).all()
    items = []
    for fav, v in rows:
        current = _normalize_phone(v.phone)
        confirmed = _normalize_phone(fav.confirmed_phone_normalized or fav.confirmed_phone)
        phone_confirmed = bool(fav.phone_confirmed_status == "confirmed" and current and confirmed and current == confirmed)
        items.append({
            "id": fav.id, "vendor_id": v.id, "vendor_name": v.name, "vendor_phone": v.phone,
            "vendor_town": v.town, "vendor_pincode": v.pincode, "vendor_address": v.address,
            "vendor_products_summary": v.products_summary,
            "vendor_is_verified": bool(v.is_verified), "business_verified": bool(v.is_verified),
            "phone_confirmed_by_builder": phone_confirmed,
            "phone_confirmed_status": fav.phone_confirmed_status,
            "confirmed_phone": fav.confirmed_phone,
            "phone_confirmed_at": fav.phone_confirmed_at.isoformat() if fav.phone_confirmed_at else None,
            "reported_material_ids": json.loads(fav.reported_material_ids_json or "[]"),
            "reported_material_names": json.loads(fav.reported_material_names_json or "[]"),
            "notes": fav.notes or "",
        })
    return {"items": items}


@router.post("")
def upsert_favourite(payload: dict = Body(...), db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _require_builder(user)
    vendor_id = str(payload.get("vendor_id") or "").strip()
    if not vendor_id:
        raise HTTPException(status_code=400, detail="vendor_id is required")
    vendor = db.execute(select(Vendor).where(Vendor.id == vendor_id)).scalar_one_or_none()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")

    confirm_phone = payload.get("confirm_phone") is True
    phone_valid = payload.get("phone_valid") is True
    phone_invalid = payload.get("phone_valid") is False and payload.get("phone_confirmation_submitted") is True
    current_phone = vendor.phone or ""
    current_norm = _normalize_phone(current_phone)
    material_ids = [str(x) for x in (payload.get("reported_material_ids") or []) if str(x).strip()][:100]
    material_names = [str(x).strip() for x in (payload.get("reported_material_names") or []) if str(x).strip()][:100]
    notes = str(payload.get("notes") or "")[:2000] or None
    now = datetime.now(timezone.utc)

    fav = db.execute(select(BuilderVendorFavourite).where(
        BuilderVendorFavourite.org_id == user.org_id,
        BuilderVendorFavourite.builder_user_id == user.id,
        BuilderVendorFavourite.vendor_id == vendor_id,
    )).scalar_one_or_none()

    status = "unconfirmed"
    if confirm_phone and phone_valid:
        if not current_norm:
            raise HTTPException(status_code=400, detail="Vendor has no phone number to confirm.")
        status = "confirmed"
    elif confirm_phone and phone_invalid:
        status = "invalid"

    if fav is None:
        fav = BuilderVendorFavourite(
            org_id=user.org_id, builder_user_id=user.id, vendor_id=vendor_id,
            is_favourite=True, phone_confirmed_status=status,
            confirmed_phone=current_phone if status in {"confirmed","invalid"} else None,
            confirmed_phone_normalized=current_norm if status in {"confirmed","invalid"} else None,
            phone_confirmed_at=now if status == "confirmed" else None,
            reported_material_ids_json=json.dumps(material_ids),
            reported_material_names_json=json.dumps(material_names),
            notes=notes,
        )
        db.add(fav)
    else:
        fav.is_favourite = True
        if status != "unconfirmed":
            fav.phone_confirmed_status = status
            fav.confirmed_phone = current_phone
            fav.confirmed_phone_normalized = current_norm or None
            fav.phone_confirmed_at = now if status == "confirmed" else fav.phone_confirmed_at
        fav.reported_material_ids_json = json.dumps(material_ids)
        fav.reported_material_names_json = json.dumps(material_names)
        fav.notes = notes
        fav.updated_at = now

    if confirm_phone and (phone_valid or phone_invalid) and current_norm:
        existing = db.execute(select(VendorPhoneConfirmation).where(
            VendorPhoneConfirmation.builder_user_id == user.id,
            VendorPhoneConfirmation.vendor_id == vendor_id,
            VendorPhoneConfirmation.phone_normalized == current_norm,
            VendorPhoneConfirmation.status == "confirmed",
        )).scalar_one_or_none()
        rec_status = "confirmed" if phone_valid else "invalid"
        if existing:
            existing.status = rec_status
            existing.materials_confirmed_json = json.dumps([{"name": n} for n in material_names])
            existing.notes = notes
            existing.invalidated_at = now if phone_invalid else None
            existing.invalidation_reason = "reported_invalid_by_builder" if phone_invalid else None
            existing.updated_at = now
        else:
            db.add(VendorPhoneConfirmation(
                vendor_id=vendor_id, builder_user_id=user.id, org_id=user.org_id,
                phone_number=current_phone, phone_normalized=current_norm, status=rec_status,
                confirmed_after_call=True,
                materials_confirmed_json=json.dumps([{"name": n} for n in material_names]),
                notes=notes,
                invalidated_at=now if phone_invalid else None,
                invalidation_reason="reported_invalid_by_builder" if phone_invalid else None,
            ))

    db.commit()
    return {"ok": True, "vendor_id": vendor_id, "phone_confirmed_status": fav.phone_confirmed_status}


@router.delete("/{vendor_id}")
def remove_favourite(vendor_id: str, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _require_builder(user)
    fav = db.execute(select(BuilderVendorFavourite).where(
        BuilderVendorFavourite.org_id == user.org_id,
        BuilderVendorFavourite.builder_user_id == user.id,
        BuilderVendorFavourite.vendor_id == vendor_id,
    )).scalar_one_or_none()
    if fav:
        fav.is_favourite = False
        fav.updated_at = datetime.now(timezone.utc)
        db.commit()
    return {"ok": True}
