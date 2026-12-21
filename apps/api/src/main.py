import os
import sys

# Ensure project root is in sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from apps.api.src.core.config import settings
from apps.api.src.core.object_storage import validate_object_storage_configuration
from apps.api.src.modules.health import router as health_router
from apps.api.src.modules.auth import router as auth_router
from apps.api.src.modules.catalogue import router as catalogue_router
from apps.api.src.modules.services import router as services_router
from apps.api.src.modules.vendors import router as vendors_router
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
app = FastAPI(
    title=settings.PROJECT_NAME,
    description="NanjilBuilds.in — Construction Procurement & Materials Directory Platform for Kanyakumari District",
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

# Register Routers under /api/v1
api_v1_prefix = settings.API_V1_STR
app.include_router(health_router, prefix=api_v1_prefix)

@app.get("/")
def root():
    return {
        "platform": "NanjilBuilds.in",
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
