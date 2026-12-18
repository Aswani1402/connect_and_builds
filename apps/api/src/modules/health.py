from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from packages.db.session import get_db
from packages.db.models import Material, Vendor, Organization, Project

router = APIRouter(prefix="/health", tags=["Health"])

@router.get("")
def health_check(db: Session = Depends(get_db)):
    # Verify DB connectivity and record counts
    materials_count = db.query(Material).count()
    vendors_count = db.query(Vendor).count()
    return {
        "status": "healthy",
        "service": "Connect and Builds API",
        "version": "1.0.0",
        "database": {
            "status": "connected",
            "materials_count": materials_count,
            "vendors_count": vendors_count
        }
    }
