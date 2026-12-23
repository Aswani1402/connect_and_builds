import os
import sys
import logging
import uuid

# Ensure project root is in sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from apps.api.src.core.config import settings
from apps.api.src.core.object_storage import validate_object_storage_configuration
from apps.api.src.modules.health import router as health_router
from apps.api.src.modules.auth import router as auth_router
from apps.api.src.modules.catalogue import router as catalogue_router
from apps.api.src.modules.services import router as services_router
from apps.api.src.modules.vendors import router as vendors_router
from apps.api.src.modules.builders import router as builders_router
from apps.api.src.modules.vendor_favourites import router as vendor_favourites_router
from apps.api.src.modules.catalogue_workflow import (
    admin_workflow_router,
    vendor_workflow_router,
)
from apps.api.src.modules.projects import router as projects_router
from apps.api.src.modules.procurement import router as procurement_router
from apps.api.src.modules.amal import router as amal_router
from apps.api.src.modules.notifications import router as notifications_router
from apps.api.src.modules.admin import router as admin_router
from apps.api.src.modules.integrations import router as integrations_router

logger = logging.getLogger("nanjilbuilds.api")

app = FastAPI(
    title=settings.PROJECT_NAME,
    description="Connect and Build — Construction Procurement & Materials Directory Platform for Kanyakumari District",
    version="1.0.0",
    docs_url="/docs",
    redoc_url="/redoc"
)

# Validate hosted storage configuration without contacting the provider. Local
# development/test adapters remain available only outside staging/production.
validate_object_storage_configuration()

# CORS Middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _new_request_id() -> str:
    return uuid.uuid4().hex


def _safe_log_error(request_id: str, exc: Exception, context: str = ""):
    # Never log secrets: passwords/tokens/API keys/OTP values are not included here.
    try:
        logger.error(
            "request_id=%s context=%s error_type=%s message=%s",
            request_id,
            context,
            type(exc).__name__,
            str(exc)[:2000],
            exc_info=True,
        )
    except Exception:
        pass


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    # Route handlers raise HTTPException with controlled, safe messages. Preserve them
    # (4xx and intentional 5xx such as 503) without echoing raw internal exception text.
    request_id = request.headers.get("x-request-id") or _new_request_id()
    content = {"detail": exc.detail if isinstance(exc.detail, (str, dict, list)) else "Request error", "request_id": request_id}
    # Preserve framework/route response headers such as Retry-After (429) and
    # WWW-Authenticate (401), and attach our correlation id.
    response_headers = dict(getattr(exc, "headers", None) or {})
    response_headers["X-Request-Id"] = request_id
    if exc.status_code >= 500:
        _safe_log_error(request_id, exc, context="http_5xx")
    return JSONResponse(status_code=exc.status_code, content=content, headers=response_headers)


def _sanitize_validation_errors(errors: list) -> list:
    """Return field-level validation feedback without echoing submitted values.

    Pydantic v2 includes the raw submitted value under ``input`` (and nested
    exception/context under ``ctx``/``url``). Those can contain passwords, OTPs,
    tokens, phone numbers or other secrets, so they are stripped. ``loc``,
    ``msg`` and ``type`` are retained to keep useful, actionable feedback.
    """
    safe: list = []
    for err in errors or []:
        if not isinstance(err, dict):
            safe.append({"msg": "Invalid request."})
            continue
        item = {
            "loc": err.get("loc"),
            "msg": err.get("msg") or "Invalid value.",
            "type": err.get("type") or "value_error",
        }
        # Defensive: never allow a raw submitted object/value to be re-attached.
        # (input/ctx/url are intentionally dropped; no recursive copy of values.)
        safe.append(item)
    return safe


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    # Preserve useful field-level validation feedback WITHOUT echoing secrets/values.
    request_id = request.headers.get("x-request-id") or _new_request_id()
    safe_errors = _sanitize_validation_errors(exc.errors())
    logger.warning("request_id=%s validation_error path=%s errors=%s", request_id, request.url.path, safe_errors)
    return JSONResponse(
        status_code=422,
        content={"detail": safe_errors, "request_id": request_id},
        headers={"X-Request-Id": request_id},
    )


# NOTE: Unexpected database/programming errors are intentionally NOT intercepted by a
# broad SQLAlchemyError/Exception handler here. Starlette's ServerErrorMiddleware already
# returns a generic non-debug HTTP 500 with no SQL, filesystem paths, credentials or
# exception messages in the body, and logs the traceback server-side. A consuming catch-all
# would also alter exception propagation and break savepoint/retry semantics that require
# non-retryable errors (e.g. foreign-key IntegrityError) to surface rather than be masked as
# a handled response. Intentional HTTP/validation errors are handled above with request ids.

# Register Routers under /api/v1
api_v1_prefix = settings.API_V1_STR
app.include_router(health_router, prefix=api_v1_prefix)

@app.get("/")
def root():
    return {
        "platform": "Connect and Build",
        "description": "Construction Materials Directory & Procurement SaaS for Kanyakumari District",
        "documentation": "/docs",
        "health": f"{api_v1_prefix}/health",
        "api_v1": api_v1_prefix,
    }

app.include_router(auth_router, prefix=api_v1_prefix)
app.include_router(catalogue_router, prefix=api_v1_prefix)
app.include_router(services_router, prefix=api_v1_prefix)
# Catalogue workflow routes must be registered before the legacy vendor routes
# so the enhanced import endpoints take precedence while keeping legacy shapes.
app.include_router(vendor_workflow_router, prefix=api_v1_prefix)
app.include_router(vendors_router, prefix=api_v1_prefix)
app.include_router(builders_router, prefix=api_v1_prefix)
app.include_router(vendor_favourites_router, prefix=api_v1_prefix + '/builder/favourites', tags=['vendor-favourites'])
app.include_router(projects_router, prefix=api_v1_prefix)
app.include_router(procurement_router, prefix=api_v1_prefix)
app.include_router(amal_router, prefix=api_v1_prefix)
app.include_router(notifications_router, prefix=api_v1_prefix)
app.include_router(admin_workflow_router, prefix=api_v1_prefix)
app.include_router(admin_router, prefix=api_v1_prefix)
app.include_router(integrations_router, prefix=api_v1_prefix)

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("apps.api.src.main:app", host="0.0.0.0", port=8000, reload=True)
