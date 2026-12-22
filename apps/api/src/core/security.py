import base64
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Optional
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy.orm import Session

from apps.api.src.core.config import settings
from packages.db.session import get_db
from packages.db.models import User, Organization, AuditLog
from packages.db.models.auth_org import Organization as OrganizationModel

oauth2_scheme = OAuth2PasswordBearer(tokenUrl=f"{settings.API_V1_STR}/auth/login")
JWT_ALGORITHM = "HS256"
MAX_TOKEN_LENGTH = 8192
BUILDER_ROLES = {"buyer", "approver", "builder", "viewer"}
VENDOR_ROLES = {"vendor", "vendor_admin"}


def role_allowed_for_org(role: Optional[str], org_type: Optional[str]) -> bool:
    if role == "admin" or role == "platform_admin":
        return org_type == "admin"
    if role in BUILDER_ROLES:
        return org_type == "builder"
    if role in VENDOR_ROLES:
        return org_type == "vendor"
    return False


def active_org_for_user(db: Session, user: User) -> Optional[Organization]:
    if not user or not getattr(user, "org_id", None):
        return None
    org = (
        db.query(OrganizationModel)
        .filter(OrganizationModel.id == user.org_id, OrganizationModel.is_active == True)  # noqa: E712
        .first()
    )
    if org is None:
        return None
    if not role_allowed_for_org(getattr(user, "role", None), getattr(org, "org_type", None)):
        return None
    return org

INSECURE_PLACEHOLDER_SECRETS = {
    "nanjilbuilds_super_secure_secret_key_kanyakumari_2026",
    "changeme",
    "secret",
    "test-secret",
    "default-secret",
}


class SigningConfigError(RuntimeError):
    pass


# --- In-process login throttling (per worker; defence-in-depth, no external store) ---
_LOGIN_WINDOW_SECONDS = 15 * 60
_LOGIN_MAX_ATTEMPTS = 8
_login_attempts: dict[str, deque] = defaultdict(deque)
_login_lock = threading.Lock()


def _rate_key(identifier: str) -> str:
    return (identifier or "anonymous").strip().lower()[:200]


def check_login_rate_limit(identifier: str) -> None:
    """Raise HTTP 429 once the identifier has exceeded the failure budget."""
    now = time.time()
    key = _rate_key(identifier)
    with _login_lock:
        bucket = _login_attempts[key]
        while bucket and (now - bucket[0]) > _LOGIN_WINDOW_SECONDS:
            bucket.popleft()
        if len(bucket) >= _LOGIN_MAX_ATTEMPTS:
            retry_after = int(_LOGIN_WINDOW_SECONDS - (now - bucket[0])) + 1
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed sign-in attempts. Please try again later.",
                headers={"Retry-After": str(max(1, retry_after))},
            )


def register_login_failure(identifier: str) -> None:
    now = time.time()
    key = _rate_key(identifier)
    with _login_lock:
        _login_attempts[key].append(now)


def clear_login_failures(identifier: str) -> None:
    with _login_lock:
        _login_attempts.pop(_rate_key(identifier), None)


def token_version_matches(user, payload: dict) -> bool:
    """A token is valid only for the user token_version it was minted against."""
    try:
        claim = int(payload.get("tv", 0) or 0)
    except (TypeError, ValueError):
        return False
    return int(getattr(user, "token_version", 0) or 0) == claim


def bump_token_version(db, user) -> int:
    """Invalidate every outstanding JWT for the user. Returns the new version."""
    user.token_version = int(getattr(user, "token_version", 0) or 0) + 1
    db.commit()
    db.refresh(user)
    return int(user.token_version)


def _validate_secret(raw: Optional[str], label: str) -> str:
    val = (raw or "").strip()
    if not val or len(val) < 16 or val in INSECURE_PLACEHOLDER_SECRETS:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"{label} is not properly configured on the server.",
        )
    return val


def get_jwt_signing_secret() -> str:
    raw = os.getenv("JWT_SECRET_KEY") or os.getenv("SECRET_KEY") or settings.SECRET_KEY
    return _validate_secret(raw, "Session signing secret")


def get_vendor_invite_signing_key() -> bytes:
    dedicated = (os.getenv("RFQ_INVITE_SECRET") or settings.RFQ_INVITE_SECRET or "").strip()
    if dedicated:
        return _validate_secret(dedicated, "RFQ invite signing secret").encode("utf-8")
    base = get_jwt_signing_secret().encode("utf-8")
    return hmac.new(base, b"nanjilbuilds:rfq_vendor_invite:v1", hashlib.sha256).digest()


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def create_vendor_invite_token(rfq_id: str, vendor_id: str, ttl_seconds: int = 60 * 60 * 24 * 30) -> str:
    key = get_vendor_invite_signing_key()
    now = int(datetime.now(timezone.utc).timestamp())
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url(
        json.dumps(
            {
                "kind": "vendor_invite",
                "rfq_id": rfq_id,
                "vendor_id": vendor_id,
                "iat": now,
                "exp": now + ttl_seconds,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    segment = f"{header}.{payload}"
    sig = _b64url(hmac.new(key, segment.encode("utf-8"), hashlib.sha256).digest())
    return f"{segment}.{sig}"


def verify_vendor_invite_token(token: str, expected_rfq_id: Optional[str] = None) -> Optional[dict]:
    key = get_vendor_invite_signing_key()
    if not token or len(token) > MAX_TOKEN_LENGTH:
        return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
        if not isinstance(header, dict) or header.get("alg") != JWT_ALGORITHM:
            return None
        if header.get("typ") not in (None, "JWT"):
            return None
    except Exception:
        return None
    segment = f"{parts[0]}.{parts[1]}"
    expected = _b64url(hmac.new(key, segment.encode("utf-8"), hashlib.sha256).digest())
    if not hmac.compare_digest(expected, parts[2]):
        return None
    try:
        payload = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
        if not isinstance(payload, dict) or payload.get("kind") != "vendor_invite":
            return None
        exp = payload.get("exp")
        if isinstance(exp, bool) or not isinstance(exp, (int, float)):
            return None
        if datetime.now(timezone.utc).timestamp() > float(exp):
            return None
        if not isinstance(payload.get("rfq_id"), str) or not payload.get("rfq_id"):
            return None
        if not isinstance(payload.get("vendor_id"), str) or not payload.get("vendor_id"):
            return None
        if expected_rfq_id and payload.get("rfq_id") != expected_rfq_id:
            return None
        return {"rfq_id": payload["rfq_id"], "vendor_id": payload["vendor_id"]}
    except Exception:
        return None


def _decode_session_payload(token: str) -> Optional[dict]:
    if not token or len(token) > MAX_TOKEN_LENGTH:
        return None
    secret = get_jwt_signing_secret()
    try:
        payload = jwt.decode(
            token,
            secret,
            algorithms=[JWT_ALGORITHM],
            options={
                "require": ["sub", "exp", "iat", "role", "org_id"],
                "verify_signature": True,
                "verify_exp": True,
                "verify_iat": True,
            },
        )
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    if not isinstance(payload.get("sub"), str) or not payload["sub"].strip():
        return None
    if not isinstance(payload.get("role"), str) or not payload["role"]:
        return None
    if not isinstance(payload.get("org_id"), str) or not payload["org_id"]:
        return None
    exp = payload.get("exp")
    iat = payload.get("iat")
    now = datetime.now(timezone.utc).timestamp()
    if isinstance(exp, bool) or not isinstance(exp, (int, float)) or now > float(exp):
        return None
    if isinstance(iat, bool) or not isinstance(iat, (int, float)) or float(iat) > now + 60:
        return None
    return payload


def get_optional_current_user(request: Request, db: Session = Depends(get_db)) -> Optional[User]:
    auth_header = request.headers.get("authorization") or ""
    if not auth_header.lower().startswith("bearer "):
        return None
    token = auth_header[7:].strip()
    if not token:
        return None
    payload = _decode_session_payload(token)
    if payload is None:
        return None
    user_id = payload.get("sub")
    user = db.query(User).filter(User.id == user_id, User.is_active == True).first()  # noqa: E712
    if user is None or not token_version_matches(user, payload):
        return None
    if str(payload.get("org_id")) != str(user.org_id) or str(payload.get("role")) != str(user.role):
        return None
    if active_org_for_user(db, user) is None:
        return None
    return user

def hash_password(password: str) -> str:
    """Secure PBKDF2-HMAC-SHA256 with 600,000 iterations (OWASP standard, salted)"""
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 600_000)
    return f"pbkdf2:sha256:600000${salt}${dk.hex()}"

def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verifies both modern PBKDF2 hashes and legacy plain SHA-256 hashes with constant-time comparison"""
    if hashed_password.startswith("pbkdf2:sha256:"):
        parts = hashed_password.split("$")
        if len(parts) == 3:
            _, salt, expected_hash = parts
            dk = hashlib.pbkdf2_hmac("sha256", plain_password.encode("utf-8"), salt.encode("utf-8"), 600_000)
            return hmac.compare_digest(dk.hex(), expected_hash)
    # Backward compatibility fallback for existing plain SHA-256 hashes
    legacy_hash = hashlib.sha256(plain_password.encode("utf-8")).hexdigest()
    return hmac.compare_digest(legacy_hash, hashed_password)

def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    secret = get_jwt_signing_secret()
    to_encode = data.copy()
    now = datetime.now(timezone.utc)
    expire = now + (expires_delta or timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES))
    to_encode.update({"iat": now, "exp": expire})
    return jwt.encode(to_encode, secret, algorithm=JWT_ALGORITHM)


def get_current_user(token: str = Depends(oauth2_scheme), db: Session = Depends(get_db)) -> User:
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    payload = _decode_session_payload(token)
    if payload is None:
        raise credentials_exception
    user_id: str = payload.get("sub")
    user = db.query(User).filter(User.id == user_id, User.is_active == True).first()  # noqa: E712
    if user is None or not token_version_matches(user, payload):
        raise credentials_exception
    if str(payload.get("org_id")) != str(user.org_id) or str(payload.get("role")) != str(user.role):
        raise credentials_exception
    if active_org_for_user(db, user) is None:
        raise credentials_exception
    return user


def require_roles(*allowed_roles):
    """Role-based access control dependency"""
    def role_checker(current_user: User = Depends(get_current_user)):
        is_admin = current_user.role in {"admin", "platform_admin"}
        if current_user.role not in allowed_roles and not is_admin:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Operation not permitted for role: {current_user.role}"
            )
        return current_user
    return role_checker


OTP_PROOF_TTL_SECONDS = 300


def _otp_proof_key() -> bytes:
    base = get_jwt_signing_secret().encode("utf-8")
    return hmac.new(base, b"nanjilbuilds:registration_otp_proof:v1", hashlib.sha256).digest()


def create_otp_proof(otp_id: str, phone: str, purpose: str, ttl_seconds: int = OTP_PROOF_TTL_SECONDS) -> str:
    now = int(datetime.now(timezone.utc).timestamp())
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url(json.dumps({
        "kind": "registration_otp_proof",
        "otp_id": str(otp_id),
        "phone": str(phone),
        "purpose": str(purpose),
        "iat": now,
        "exp": now + ttl_seconds,
    }, separators=(",", ":")).encode("utf-8"))
    segment = f"{header}.{payload}"
    sig = _b64url(hmac.new(_otp_proof_key(), segment.encode("utf-8"), hashlib.sha256).digest())
    return f"{segment}.{sig}"


def verify_otp_proof(token: str, expected_phone: str, expected_purpose: Optional[str] = "registration") -> Optional[dict]:
    if not token or len(token) > MAX_TOKEN_LENGTH:
        return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
        if not isinstance(header, dict) or header.get("alg") != JWT_ALGORITHM:
            return None
    except Exception:
        return None
    segment = f"{parts[0]}.{parts[1]}"
    expected = _b64url(hmac.new(_otp_proof_key(), segment.encode("utf-8"), hashlib.sha256).digest())
    if not hmac.compare_digest(expected, parts[2]):
        return None
    try:
        payload = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
        if not isinstance(payload, dict) or payload.get("kind") != "registration_otp_proof":
            return None
        exp = payload.get("exp")
        if isinstance(exp, bool) or not isinstance(exp, (int, float)):
            return None
        if datetime.now(timezone.utc).timestamp() > float(exp):
            return None
        if payload.get("phone") != expected_phone:
            return None
        if expected_purpose is not None and payload.get("purpose") != expected_purpose:
            return None
        if not isinstance(payload.get("otp_id"), str) or not payload.get("otp_id"):
            return None
        return payload
    except Exception:
        return None

def log_audit_event(
    db: Session,
    action: str,
    entity_type: str,
    entity_id: str,
    user: Optional[User] = None,
    org_id: Optional[str] = None,
    details: Optional[dict] = None
):
    audit_entry = AuditLog(
        org_id=org_id or (user.org_id if user else None),
        user_id=user.id if user else None,
        action=action,
        entity_type=entity_type,
        entity_id=entity_id,
        details=json.dumps(details or {}),
        ip_address="127.0.0.1"
    )
    db.add(audit_entry)
    db.commit()
