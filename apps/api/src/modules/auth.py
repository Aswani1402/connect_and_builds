import hashlib
import hmac
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from pydantic import BaseModel
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import func, update
from sqlalchemy.orm import Session

from apps.api.src.core.config import settings
from apps.api.src.core.security import (
    verify_password, hash_password, create_access_token,
    get_current_user, log_audit_event,
    check_login_rate_limit, register_login_failure, clear_login_failures,
    bump_token_version, get_jwt_signing_secret,
    active_org_for_user, role_allowed_for_org, verify_otp_proof,
)
from apps.api.src.core.whatsapp import OTPError, normalize_phone, verify_otp
from packages.db.session import get_db
from packages.db.models import (
    User, Organization, Vendor, VendorVerification, BuilderBusinessProfile,
    PasswordResetToken, AdminTwoFactorChallenge, WhatsAppOTP,
)

router = APIRouter(prefix="/auth", tags=["Authentication"])

PASSWORD_RESET_TTL_MINUTES = 30
ADMIN_2FA_TTL_SECONDS = 600

# India GSTIN (15-char) and 6-digit PIN validation shared by registration.
GSTIN_RE = re.compile(r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$")
PIN_RE = re.compile(r"^\d{6}$")
BUSINESS_EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")


def _blank_to_none(value):
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _normalize_gstin(value):
    """Return normalized GSTIN, None when blank; raise 400 when malformed."""
    text = _blank_to_none(value)
    if text is None:
        return None
    normalized = re.sub(r"\s+", "", text).upper()
    if not GSTIN_RE.fullmatch(normalized):
        raise HTTPException(status_code=400, detail="Invalid GSTIN format.")
    return normalized


class RegisterRequest(BaseModel):
    email: str
    password: str
    full_name: str
    phone: Optional[str] = None
    org_name: Optional[str] = None
    org_type: str = "builder" # builder or vendor (admin strictly prohibited)
    role: Optional[str] = None # buyer, vendor_admin
    business_name: Optional[str] = None
    address: Optional[str] = None
    town: Optional[str] = None
    pincode: Optional[str] = None
    products_summary: Optional[str] = None
    description: Optional[str] = None
    logo_url: Optional[str] = None
    whatsapp_opt_in: bool = False
    # Builder business profile (Step 3.2). All optional; identity stays in
    # users/organizations and the OTP auth phone is distinct from business_phone.
    legal_name: Optional[str] = None
    contact_person: Optional[str] = None
    business_phone: Optional[str] = None
    business_email: Optional[str] = None
    whatsapp_number: Optional[str] = None
    district: Optional[str] = None
    state: Optional[str] = None
    gstin: Optional[str] = None
    otp_proof: Optional[str] = None
    otp_token: Optional[str] = None
    otp_code: Optional[str] = None

class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user_id: str
    email: str
    full_name: str
    phone: Optional[str] = None
    role: str
    org_id: str
    org_name: str
    org_type: str
    vendor_id: Optional[str] = None


class TwoFactorVerifyRequest(BaseModel):
    challenge_id: str
    code: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class PasswordResetRequest(BaseModel):
    email: str


class PasswordResetConfirmRequest(BaseModel):
    token: str
    new_password: str


def _is_production() -> bool:
    return (settings.ENVIRONMENT or os.getenv("ENVIRONMENT", "")).strip().lower() in {"production", "prod"}


def _client_ip(request: Optional[Request]) -> str:
    if request is None:
        return "unknown"
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "unknown")[:64]


def _issue_access_token(user: User) -> str:
    return create_access_token(
        data={
            "sub": user.id,
            "role": user.role,
            "org_id": user.org_id,
            "tv": int(getattr(user, "token_version", 0) or 0),
        }
    )


def _build_token_response(user: User, org: Optional[Organization], vendor_id: Optional[str] = None) -> TokenResponse:
    return TokenResponse(
        access_token=_issue_access_token(user),
        user_id=user.id,
        email=user.email,
        full_name=user.full_name,
        phone=user.phone,
        role=user.role,
        org_id=user.org_id,
        org_name=org.name if org else "",
        org_type=org.org_type if org else "",
        vendor_id=vendor_id,
    )


def _hash_2fa_code(challenge_id: str, code: str) -> str:
    secret = get_jwt_signing_secret().encode("utf-8")
    return hmac.new(secret, f"admin2fa:{challenge_id}:{code}".encode("utf-8"), hashlib.sha256).hexdigest()


def _create_admin_2fa_challenge(db: Session, user: User) -> tuple[AdminTwoFactorChallenge, str]:
    code = f"{secrets.randbelow(1_000_000):06d}"
    challenge = AdminTwoFactorChallenge(
        user_id=user.id,
        code_hash="pending",
        expires_at=_utc_now() + timedelta(seconds=ADMIN_2FA_TTL_SECONDS),
        delivery_status="mock_sent",
    )
    db.add(challenge)
    db.flush()
    challenge.code_hash = _hash_2fa_code(challenge.id, code)
    db.commit()
    db.refresh(challenge)
    return challenge, code


@router.post("/login")
def login(request: Request, form_data: OAuth2PasswordRequestForm = Depends(), db: Session = Depends(get_db)):
    username = (form_data.username or "").strip()
    rate_key = f"{_client_ip(request)}:{username.lower()}"
    check_login_rate_limit(rate_key)

    # The account identifier on this platform is the email address. A bare
    # username (e.g. "admin") is not a registered identifier; reject it with a
    # precise, safe message. Returning 401 (not 422) keeps authentication
    # failures indistinguishable to callers, preserving the anti-enumeration
    # security contract.
    if not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", username):
        register_login_failure(rate_key)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Sign in with your registered email address (e.g. name@company.com). A bare username is not recognised.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = db.query(User).filter(func.lower(User.email) == username.lower()).first()
    if not user or not verify_password(form_data.password, user.hashed_password):
        register_login_failure(rate_key)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not user.is_active:
        register_login_failure(rate_key)
        raise HTTPException(status_code=400, detail="Account is deactivated")

    # Safe progressive hash upgrade: upgrade legacy plain SHA-256 to modern salted PBKDF2
    if not user.hashed_password.startswith("pbkdf2:"):
        user.hashed_password = hash_password(form_data.password)
        db.commit()

    clear_login_failures(rate_key)
    org = active_org_for_user(db, user)
    if org is None:
        register_login_failure(rate_key)
        raise HTTPException(status_code=403, detail="Account is not active.")

    # Administrator two-factor authentication (mock OTP delivery; no external message).
    if user.role in {"admin", "platform_admin"} and settings.ADMIN_2FA_ENABLED:
        challenge, code = _create_admin_2fa_challenge(db, user)
        payload = {
            "requires_2fa": True,
            "challenge_id": challenge.id,
            "expires_in": ADMIN_2FA_TTL_SECONDS,
            "delivery": "mock",
        }
        if not _is_production():
            payload["debug_code"] = code
        log_audit_event(db, "ADMIN_2FA_CHALLENGE_ISSUED", "user", user.id, user=user)
        return payload

    log_audit_event(db, "LOGIN_SUCCESS", "user", user.id, user=user)
    return _build_token_response(user, org)


def _utc_now() -> datetime:
    """Return current UTC time as a naive datetime (matches SQLite storage)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


@router.post("/login/2fa")
def login_two_factor(req: TwoFactorVerifyRequest, request: Request, db: Session = Depends(get_db)):
    rate_key = f"{_client_ip(request)}:2fa:{req.challenge_id}"
    check_login_rate_limit(rate_key)

    challenge = db.query(AdminTwoFactorChallenge).filter(AdminTwoFactorChallenge.id == req.challenge_id).first()
    if not challenge or challenge.consumed_at is not None:
        raise HTTPException(status_code=401, detail="Invalid or already used verification challenge.")
    if challenge.expires_at < _utc_now():
        raise HTTPException(status_code=401, detail="Verification challenge has expired.")
    if challenge.attempts >= challenge.max_attempts:
        raise HTTPException(status_code=429, detail="Too many verification attempts.")

    expected = _hash_2fa_code(challenge.id, (req.code or "").strip())
    if not hmac.compare_digest(expected, challenge.code_hash or ""):
        challenge.attempts += 1
        db.commit()
        register_login_failure(rate_key)
        raise HTTPException(status_code=401, detail="Incorrect verification code.")

    challenge.consumed_at = _utc_now()
    db.commit()
    clear_login_failures(rate_key)

    user = db.query(User).filter(User.id == challenge.user_id, User.is_active == True).first()
    if not user:
        raise HTTPException(status_code=401, detail="Account is not active.")
    org = active_org_for_user(db, user)
    if org is None:
        raise HTTPException(status_code=403, detail="Account is not active.")
    log_audit_event(db, "ADMIN_2FA_SUCCESS", "user", user.id, user=user)
    return _build_token_response(user, org)


@router.post("/logout")
def logout(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    bump_token_version(db, user)
    log_audit_event(db, "LOGOUT_ALL_SESSIONS", "user", user.id, user=user)
    return {"status": "success", "message": "All sessions have been revoked."}


@router.post("/change-password")
def change_password(req: ChangePasswordRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if not verify_password(req.current_password, user.hashed_password):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    if len(req.new_password or "") < 8:
        raise HTTPException(status_code=400, detail="New password must be at least 8 characters long.")
    user.hashed_password = hash_password(req.new_password)
    bump_token_version(db, user)
    log_audit_event(db, "PASSWORD_CHANGED", "user", user.id, user=user)
    return {"status": "success", "message": "Password changed. Please sign in again."}


@router.post("/password-reset/request")
def request_password_reset(req: PasswordResetRequest, request: Request, db: Session = Depends(get_db)):
    email = (req.email or "").strip().lower()
    user = db.query(User).filter(func.lower(User.email) == email).first() if email else None
    response = {"status": "success", "message": "If the account exists, a reset link has been issued."}
    if user and user.is_active:
        raw_token = secrets.token_urlsafe(32)
        db.add(
            PasswordResetToken(
                user_id=user.id,
                token_hash=hashlib.sha256(raw_token.encode("utf-8")).hexdigest(),
                expires_at=_utc_now() + timedelta(minutes=PASSWORD_RESET_TTL_MINUTES),
                requested_ip=_client_ip(request),
                delivery_status="mock_sent",
            )
        )
        db.commit()
        log_audit_event(db, "PASSWORD_RESET_REQUESTED", "user", user.id, user=user)
        if not _is_production():
            response["debug_token"] = raw_token
    return response


@router.post("/password-reset/confirm")
def confirm_password_reset(req: PasswordResetConfirmRequest, db: Session = Depends(get_db)):
    if len(req.new_password or "") < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters long.")
    token_hash = hashlib.sha256((req.token or "").encode("utf-8")).hexdigest()
    row = (
        db.query(PasswordResetToken)
        .filter(
            PasswordResetToken.token_hash == token_hash,
            PasswordResetToken.used_at.is_(None),
            PasswordResetToken.expires_at > _utc_now(),
        )
        .first()
    )
    if not row:
        raise HTTPException(status_code=400, detail="Reset token is invalid or has expired.")
    user = db.query(User).filter(User.id == row.user_id).first()
    if not user or not user.is_active:
        raise HTTPException(status_code=400, detail="Account is not active.")
    user.hashed_password = hash_password(req.new_password)
    row.used_at = _utc_now()
    bump_token_version(db, user)
    log_audit_event(db, "PASSWORD_RESET_COMPLETED", "user", user.id, user=user)
    return {"status": "success", "message": "Password has been reset. Please sign in again."}


@router.post("/register", response_model=TokenResponse)
def register(req: RegisterRequest, db: Session = Depends(get_db)):
    # Security Guard: Admin accounts cannot be created via public registration
    if req.role == "admin" or req.org_type == "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Public admin registration is not permitted. Admin accounts must be securely provisioned."
        )

    if req.org_type not in ["builder", "vendor"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid account type. Must be either 'builder' or 'vendor'."
        )

    effective_org_type = "vendor" if req.role in {"vendor", "vendor_admin"} else req.org_type

    if len(req.password or "") < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters long")

    normalized_email = req.email.strip().lower()
    if not re.match(r"^[^\s@]+@[^\s@]+\.[^\s@]+$", normalized_email):
        raise HTTPException(status_code=400, detail="Please enter a valid email address")

    cleaned_phone = normalize_phone(req.phone)
    if not cleaned_phone or not re.match(r"^\+\d{10,15}$", cleaned_phone):
        raise HTTPException(status_code=400, detail="A verified mobile number is required for registration.")

    existing = db.query(User).filter(func.lower(User.email) == normalized_email).first()
    if existing:
        raise HTTPException(
            status_code=400,
            detail="Unable to complete registration with these details. Please sign in or try a different email.",
        )

    # Determine role & org name if omitted
    assigned_role = req.role or ("vendor_admin" if effective_org_type == "vendor" else "buyer")
    if effective_org_type == "vendor" and assigned_role not in {"vendor", "vendor_admin"}:
        assigned_role = "vendor_admin"
    if effective_org_type == "builder" and assigned_role not in {"buyer", "approver", "viewer"}:
        assigned_role = "buyer"

    # --- Builder business profile: normalize + validate (builder only) ---
    legal_name_b = contact_person_b = None
    business_phone_b = business_email_b = whatsapp_number_b = None
    district_b = state_b = gstin_b = address_b = town_b = pincode_b = None
    whatsapp_opt_in_b = False

    # --- Vendor public business profile: persistent registration fields ---
    contact_person_v = _blank_to_none(req.contact_person) or req.full_name.strip()
    business_phone_v = _blank_to_none(req.business_phone)
    whatsapp_number_v = _blank_to_none(req.whatsapp_number)
    district_v = state_v = pincode_v = gstin_v = None
    description_v = products_summary_v = logo_url_v = None
    if effective_org_type == "vendor":
        if business_phone_v:
            bp_digits = "".join(ch for ch in business_phone_v if ch.isdigit())
            if not (10 <= len(bp_digits) <= 15):
                raise HTTPException(status_code=400, detail="Enter a valid vendor business phone number (10-15 digits).")
        if whatsapp_number_v:
            wa_digits = "".join(ch for ch in whatsapp_number_v if ch.isdigit())
            if not (10 <= len(wa_digits) <= 15):
                raise HTTPException(status_code=400, detail="Enter a valid vendor WhatsApp number (10-15 digits).")
        business_phone_v = business_phone_v or cleaned_phone
        whatsapp_number_v = whatsapp_number_v or business_phone_v
        district_v = _blank_to_none(req.district)
        state_v = _blank_to_none(req.state)
        pincode_v = _blank_to_none(req.pincode)
        if pincode_v and not PIN_RE.match(pincode_v):
            raise HTTPException(status_code=400, detail="PIN code must be 6 digits.")
        gstin_v = _normalize_gstin(req.gstin)
        description_v = _blank_to_none(req.description) or _blank_to_none(req.products_summary)
        products_summary_v = _blank_to_none(req.products_summary) or description_v
        logo_url_v = _blank_to_none(req.logo_url)
        if logo_url_v:
            if not (
                logo_url_v.startswith("http://")
                or logo_url_v.startswith("https://")
                or logo_url_v.startswith("data:image/")
            ):
                raise HTTPException(status_code=400, detail="Logo must be an http(s) URL or an uploaded image.")
            if len(logo_url_v) > 1_500_000:
                raise HTTPException(status_code=400, detail="Logo image is too large; use an image under 1 MB.")
    if effective_org_type == "builder":
        legal_name_b = _blank_to_none(req.legal_name) or _blank_to_none(req.business_name) or _blank_to_none(req.org_name)
        contact_person_b = _blank_to_none(req.contact_person) or _blank_to_none(req.full_name)
        # Distinct from the OTP auth phone: never copy the private login mobile.
        business_phone_b = _blank_to_none(req.business_phone)
        business_email_b = _blank_to_none(req.business_email)
        if business_email_b:
            business_email_b = business_email_b.lower()
            if not BUSINESS_EMAIL_RE.match(business_email_b):
                raise HTTPException(status_code=400, detail="Invalid business email address.")
        whatsapp_number_b = _blank_to_none(req.whatsapp_number)
        whatsapp_opt_in_b = bool(req.whatsapp_opt_in)  # default false; explicit checkbox only
        address_b = _blank_to_none(req.address)
        town_b = _blank_to_none(req.town)
        district_b = _blank_to_none(req.district)
        state_b = _blank_to_none(req.state)
        pincode_b = _blank_to_none(req.pincode)
        if pincode_b and not PIN_RE.match(pincode_b):
            raise HTTPException(status_code=400, detail="PIN code must be 6 digits.")
        gstin_b = _normalize_gstin(req.gstin)

    # Registration is only allowed after a verified, single-use phone OTP proof.
    proof_token = (req.otp_proof or req.otp_token or "").strip()
    if proof_token:
        proof_payload = verify_otp_proof(proof_token, cleaned_phone, expected_purpose=None)
        if not proof_payload:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
        otp_row = db.query(WhatsAppOTP).filter(WhatsAppOTP.id == proof_payload.get("otp_id")).first()
        if not otp_row or otp_row.phone != cleaned_phone or otp_row.purpose not in {"registration", "phone_verification"}:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
        if proof_payload.get("purpose") != otp_row.purpose:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
        if otp_row.delivery_status != "verified" or otp_row.consumed_at is None:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
    else:
        code = (req.otp_code or "").strip()
        if not code:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
        try:
            otp_row = verify_otp(db, cleaned_phone, code, purpose="registration")
        except OTPError:
            raise HTTPException(status_code=400, detail="Phone verification is required before registration.")
        proof_payload = {"otp_id": otp_row.id}
    consumed = db.execute(
        update(WhatsAppOTP)
        .where(
            WhatsAppOTP.id == otp_row.id,
            WhatsAppOTP.phone == cleaned_phone,
            WhatsAppOTP.delivery_status == "verified",
            WhatsAppOTP.consumed_at.isnot(None),
        )
        .values(delivery_status="registration_used")
    )
    if consumed.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=400, detail="Phone verification has already been used.")

    effective_org_name = (
        (req.business_name or "").strip()
        or (req.org_name or "").strip()
        or f"{req.full_name.strip()}'s {effective_org_type.capitalize()} Group"
    )

    if effective_org_type == "vendor" and cleaned_phone:
        dup_vendor = (
            db.query(Vendor)
            .filter(
                func.lower(Vendor.name) == effective_org_name.lower(),
                Vendor.phone == cleaned_phone,
                Vendor.org_id.isnot(None),
            )
            .first()
        )
        if dup_vendor:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A supplier account with this business name and phone already exists.",
            )

    # Always allocate a fresh tenant Organization with a guaranteed unique slug
    base_slug = re.sub(r"[^a-z0-9]+", "-", effective_org_name.lower()).strip("-") or effective_org_type
    slug = f"{base_slug[:48]}-{uuid.uuid4().hex[:8]}"

    new_org = Organization(
        name=effective_org_name,
        slug=slug,
        org_type=effective_org_type,
    )
    db.add(new_org)
    db.flush()
    org_id = new_org.id

    hashed = hash_password(req.password)
    user = User(
        org_id=org_id,
        email=normalized_email,
        phone=cleaned_phone or None,
        hashed_password=hashed,
        full_name=req.full_name.strip(),
        role=assigned_role,
        is_active=True,
        is_verified=False if effective_org_type == "vendor" else True,
        token_version=0,
    )
    db.add(user)
    db.flush()

    created_vendor_id: Optional[str] = None
    if effective_org_type == "vendor":
        new_vendor = Vendor(
            org_id=org_id,
            name=effective_org_name,
            phone=business_phone_v or cleaned_phone or "Pending update",
            contact_person=contact_person_v,
            address=(req.address or "").strip() or None,
            town=(req.town or "").strip() or "Nagercoil",
            pincode=pincode_v or "629001",
            district=district_v or "Kanyakumari",
            state=state_v or "Tamil Nadu",
            gstin=gstin_v,
            products_summary=products_summary_v,
            description=description_v,
            logo_url=logo_url_v,
            whatsapp_number=whatsapp_number_v,
            verification_status="pending",
            is_verified=False,
            whatsapp_opt_in=bool(req.whatsapp_opt_in),
            is_active=True,
            is_public_directory=False,
            lead_origin="self_registered",
            claimed_by_user_id=user.id,
            claimed_at=datetime.now(timezone.utc),
        )
        db.add(new_vendor)
        db.flush()
        created_vendor_id = new_vendor.id

        db.add(
            VendorVerification(
                vendor_id=new_vendor.id,
                status="pending",
                document_type="registration_onboarding",
                requested_by=user.id,
                reviewer_notes="Submitted during vendor registration; awaiting admin approval.",
            )
        )

    elif effective_org_type == "builder":
        # Step 3.2: exactly one 1:1 builder business profile. Identity stays in
        # users/organizations; no OTP proof, token or password is stored here.
        # The whole handler is one transaction committed below, so any failure
        # before commit rolls back the org/user/profile inserts together.
        db.add(
            BuilderBusinessProfile(
                org_id=org_id,
                legal_name=legal_name_b or effective_org_name,
                contact_person=contact_person_b,
                business_phone=business_phone_b,
                business_email=business_email_b,
                whatsapp_number=whatsapp_number_b,
                whatsapp_opt_in=whatsapp_opt_in_b,
                address=address_b,
                town=town_b,
                district=district_b,
                state=state_b,
                pincode=pincode_b,
                gstin=gstin_b,
            )
        )
        db.flush()

    db.commit()
    db.refresh(user)

    log_audit_event(
        db,
        "USER_REGISTERED",
        "user",
        user.id,
        user=user,
        details={"org_type": effective_org_type, "vendor_id": created_vendor_id},
    )

    return _build_token_response(user, new_org, created_vendor_id)


@router.get("/me")
def get_current_user_profile(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    org = db.query(Organization).filter(Organization.id == user.org_id).first()
    return {
        "id": user.id,
        "email": user.email,
        "full_name": user.full_name,
        "phone": user.phone,
        "role": user.role,
        "is_verified": user.is_verified,
        "token_version": int(getattr(user, "token_version", 0) or 0),
        "organization": {
            "id": org.id if org else None,
            "name": org.name if org else None,
            "slug": org.slug if org else None,
            "type": org.org_type if org else None
        }
    }
