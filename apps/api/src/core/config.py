import os
import json
from urllib.parse import urlsplit
from pydantic_settings import BaseSettings


def _env_bool(name: str, default: bool = False) -> bool:
    raw = (os.getenv(name) or "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


def _cors_origins() -> list[str]:
    raw = (os.getenv("CORS_ORIGINS") or "").strip()
    if not raw:
        environment = (os.getenv("ENVIRONMENT") or "development").strip().lower()
        if environment in {"staging", "production"}:
            raise RuntimeError(
                "CORS_ORIGINS is required in staging and production; "
                "refusing implicit or wildcard origins"
            )
        return ["http://localhost:3000", "http://127.0.0.1:3000"]
    try:
        values = json.loads(raw) if raw.startswith("[") else raw.split(",")
    except json.JSONDecodeError as exc:
        raise RuntimeError("CORS_ORIGINS must be a JSON array or comma-separated list") from exc
    origins = [str(value).strip().rstrip("/") for value in values if str(value).strip()]
    if not origins or any("*" in origin for origin in origins):
        raise RuntimeError("CORS_ORIGINS must contain explicit origins; wildcard is not allowed")
    for origin in origins:
        parsed = urlsplit(origin)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path not in {"", "/"}:
            raise RuntimeError(
                f"CORS_ORIGINS contains an invalid explicit origin: {origin!r}"
            )
    return origins


class Settings(BaseSettings):
    PROJECT_NAME: str = "Connect and Builds API"
    API_V1_STR: str = "/api/v1"
    ENVIRONMENT: str = os.getenv("ENVIRONMENT", "development")
    SECRET_KEY: str = os.getenv("JWT_SECRET_KEY") or os.getenv("SECRET_KEY") or ""
    RFQ_INVITE_SECRET: str = os.getenv("RFQ_INVITE_SECRET") or ""
    WEBHOOK_ENCRYPTION_KEY: str = os.getenv("WEBHOOK_ENCRYPTION_KEY") or os.getenv("INTEGRATION_ENCRYPTION_KEY") or ""
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", str(60 * 12)))  # 12 hours
    ADMIN_2FA_ENABLED: bool = _env_bool("ADMIN_2FA_ENABLED", False)
    # Explicit origins only. A wildcard must never be combined with credentialed requests.
    CORS_ORIGINS: list[str] = _cors_origins()


settings = Settings()
