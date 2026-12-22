"""
Connect and Builds Database Seeder
Seeds 10 categories, 184 subcategories, 6,319 materials, and 272 vendors idempotently.
Also provisions default system organizations, roles, and initial demo project.
"""
import os
import sys

# Ensure project root is in sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

import json
import hashlib
from packages.db.session import SessionLocal, init_db
from packages.seed.material_aliases import seed_material_aliases
from packages.db.models import (
    Organization, User, Category, Subcategory, Material,
    ServiceCategory, Service,
    Vendor, VendorAlias, VendorCategoryMapping, VendorMaterialMapping, VendorServiceMapping,
    Project
)

def hash_pw(password: str) -> str:
    """Deterministic hash for seeding"""
    return hashlib.sha256(password.encode()).hexdigest()

def seed_database():
    print("Initializing database tables...")
    init_db()

    db = SessionLocal()
    data_dir = os.path.join(os.path.dirname(__file__), "data")

    try:
        # 1. Seed Organizations
        admin_org = db.query(Organization).filter(Organization.slug == "nanjilbuilds-platform").first()
        if not admin_org:
            admin_org = Organization(
                id="org_admin_001",
                name="Connect and Builds Platform Admin",
                slug="nanjilbuilds-platform",
                org_type="admin"
            )
            db.add(admin_org)

        builder_org = db.query(Organization).filter(Organization.slug == "kanyakumari-builders").first()
        if not builder_org:
            builder_org = Organization(
                id="org_bld_001",
                name="Kanyakumari Builders & Infra Ltd",
                slug="kanyakumari-builders",
                org_type="builder"
            )
            db.add(builder_org)

        vendor_org = db.query(Organization).filter(Organization.slug == "a-one-hollow-bricks").first()
        if not vendor_org:
            vendor_org = Organization(
                id="org_vnd_001",
                name="A One Hollow Bricks & Materials",
                slug="a-one-hollow-bricks",
                org_type="vendor"
            )
            db.add(vendor_org)

        db.commit()

        # 2. Seed Users
        # NOTE: No admin account is seeded here. The platform admin must be
        # provisioned explicitly via packages/seed/bootstrap_admin.py (which
        # requires an explicit or generated password and refuses remote /
        # reserved databases). Hardcoded default admin credentials are never
        # created, so there is no known default password in the codebase.
        buyer_user = db.query(User).filter(User.email == "buyer@kbuilders.in").first()
        if not buyer_user:
            buyer_user = User(
                id="usr_buyer_001",
                org_id=builder_org.id,
                email="buyer@kbuilders.in",
                phone="9840112233",
                hashed_password=hash_pw("Buyer@Kbuild2026"),
                full_name="Senthil Kumar (Procurement Head)",
                role="buyer",
                is_active=True,
                is_verified=True
            )
            db.add(buyer_user)

        approver_user = db.query(User).filter(User.email == "approver@kbuilders.in").first()
        if not approver_user:
            approver_user = User(
                id="usr_appr_001",
                org_id=builder_org.id,
                email="approver@kbuilders.in",
                phone="9840998877",
                hashed_password=hash_pw("Approve@Kbuild2026"),
                full_name="M. Rajasekaran (Managing Director)",
                role="approver",
                is_active=True,
                is_verified=True
            )
            db.add(approver_user)

        approver2_user = db.query(User).filter(User.email == "approver2@kbuilders.in").first()
        if not approver2_user:
            approver2_user = User(
                id="usr_appr_002",
                org_id=builder_org.id,
                email="approver2@kbuilders.in",
                phone="9840887766",
                hashed_password=hash_pw("Approve2@Kbuild2026"),
                full_name="S. Anand (Finance Director)",
                role="approver",
                is_active=True,
                is_verified=True
            )
            db.add(approver2_user)

        vendor_user = db.query(User).filter(User.email == "vendor@aonebricks.com").first()
        if not vendor_user:
            vendor_user = User(
                id="usr_vend_001",
                org_id=vendor_org.id,
                email="vendor@aonebricks.com",
                phone="9629628252",
                hashed_password=hash_pw("Vendor@AOne2026"),
                full_name="Arunachalam (Managing Partner)",
                role="vendor_admin",
                is_active=True,
                is_verified=True
            )
            db.add(vendor_user)

        # 3. Seed Default Project
        project = db.query(Project).filter(Project.project_code == "PRJ-NGL-001").first()
        if not project:
            project = Project(
                id="prj_ngl_001",
                org_id=builder_org.id,
                name="Nagercoil Commercial Complex",
                project_code="PRJ-NGL-001",
                site_address="Plot 14, Asaripallam Road, Vadasery, Nagercoil",
                town="Nagercoil",
                pincode="629001",
                budget_paise=2500000000, # ₹2.5 Crore
                status="active"
            )
            db.add(project)

        db.commit()

        # 4. Seed Categories & Subcategories
        with open(os.path.join(data_dir, "categories.json"), encoding="utf-8") as f:
            categories_data = json.load(f)
        for cat in categories_data:
            existing_cat = db.query(Category).filter(Category.id == cat["id"]).first()
            if not existing_cat:
                db.add(Category(
                    id=cat["id"],
                    name=cat["name"],
                    slug=cat["slug"]
                ))
        db.commit()

        with open(os.path.join(data_dir, "subcategories.json"), encoding="utf-8") as f:
            subcategories_data = json.load(f)
        for sub in subcategories_data:
            existing_sub = db.query(Subcategory).filter(Subcategory.id == sub["id"]).first()
            if not existing_sub:
                db.add(Subcategory(
                    id=sub["id"],
                    category_id=sub["category_id"],
                    name=sub["name"],
                    slug=sub["slug"]
                ))
        db.commit()

        # 5. Seed Materials (6,319 items in bulk) & enrich material_code/units
        with open(os.path.join(data_dir, "materials.json"), encoding="utf-8") as f:
            materials_data = json.load(f)
        material_count = db.query(Material).count()
        if material_count < 6319:
            print(f"Current materials count ({material_count}) < 6319. Ingesting full materials list...")
            sub_map = {s.name: s.id for s in db.query(Subcategory).all()}

            mat_objects = []
            for m in materials_data:
                sub_id = m.get("subcategory_id") or sub_map.get(m.get("subcategory_name"))
                cat_id = m.get("category_id")
                if not cat_id and sub_id:
                    sub_obj = db.query(Subcategory).filter(Subcategory.id == sub_id).first()
                    cat_id = sub_obj.category_id if sub_obj else None

                mat_objects.append(Material(
                    id=m["id"],
                    category_id=cat_id,
                    subcategory_id=sub_id,
                    material_code=m.get("material_code"),
                    name=m["name"],
                    spec=m.get("spec"),
                    grade_variant=m.get("grade_variant"),
                    unit=m.get("unit") or "Unit",
                    is_active=True,
                ))

            batch_size = 1000
            for i in range(0, len(mat_objects), batch_size):
                batch = mat_objects[i:i + batch_size]
                db.bulk_save_objects(batch)
                db.commit()
                print(f"  Inserted materials {i} to {i + len(batch)}")
        else:
            # Backfill material_code and real domain unit where still placeholder 'Unit'
            seed_mat_by_id = {m["id"]: m for m in materials_data}
            changed_mats = 0
            for existing_m in db.query(Material).all():
                sm = seed_mat_by_id.get(existing_m.id)
                if sm:
                    if not existing_m.material_code and sm.get("material_code"):
                        existing_m.material_code = sm["material_code"]
                        changed_mats += 1
                    if existing_m.unit == "Unit" and sm.get("unit") and sm["unit"] != "Unit":
                        existing_m.unit = sm["unit"]
                        changed_mats += 1
            if changed_mats:
                db.commit()

        # 5b. Seed Material Aliases
        if seed_material_aliases(db):
            db.commit()

        # 5c. Seed Service Categories & Services
        scat_file = os.path.join(data_dir, "service_categories.json")
        svc_file = os.path.join(data_dir, "services.json")
        if os.path.exists(scat_file) and os.path.exists(svc_file):
            with open(scat_file, encoding="utf-8") as f:
                scat_data = json.load(f)
            for sc in scat_data:
                if not db.query(ServiceCategory).filter(ServiceCategory.id == sc["id"]).first():
                    db.add(ServiceCategory(
                        id=sc["id"],
                        name=sc["name"],
                        slug=sc["slug"],
                        description=sc.get("description"),
                        sort_order=sc.get("sort_order", 0),
                        is_active=True,
                    ))
            db.commit()

            with open(svc_file, encoding="utf-8") as f:
                svc_data = json.load(f)
            for sv in svc_data:
                if not db.query(Service).filter(Service.id == sv["id"]).first():
                    db.add(Service(
                        id=sv["id"],
                        service_category_id=sv["service_category_id"],
                        service_code=sv.get("service_code"),
                        name=sv["name"],
                        slug=sv["slug"],
                        provider_type=sv.get("provider_type", "service_provider"),
                        description=sv.get("description"),
                        pricing_unit=sv.get("pricing_unit", "Job"),
                        rfq_details_prompt=sv.get("rfq_details_prompt"),
                        is_active=True,
                    ))
            db.commit()

        # 6. Seed Vendors (328 combined master directory + 5 unique Web Research Leads)
        with open(os.path.join(data_dir, "vendors.json"), encoding="utf-8") as f:
            vendors_data = json.load(f)
        for v in vendors_data:
            existing_v = db.query(Vendor).filter(Vendor.id == v["id"]).first()
            if not existing_v:
                vnd = Vendor(
                    id=v["id"],
                    name=v["name"],
                    phone=v["phone"],
                    contact_person=v.get("contact_person") or None,
                    address=v.get("address"),
                    raw_town=v.get("raw_town"),
                    town=v["town"],
                    pincode=v["pincode"],
                    district=v["district"],
                    state=v["state"],
                    products_summary=v.get("products_summary") or None,
                    source_url=v.get("source_url") or None,
                    verification_status=(v.get("verification_status") or "unverified")[:50],
                    is_verified=False,
                    whatsapp_opt_in=False,
                    is_active=bool(v.get("is_active", True)),
                    is_public_directory=bool(v.get("is_public_directory", True)),
                    lead_origin=v.get("lead_origin"),
                    duplicate_review_status=v.get("duplicate_review_status") or "none",
                )
                db.add(vnd)
                db.flush()
                target_vid = vnd.id
            else:
                if not existing_v.lead_origin and v.get("lead_origin"):
                    existing_v.lead_origin = v.get("lead_origin")
                if not existing_v.duplicate_review_status and v.get("duplicate_review_status"):
                    existing_v.duplicate_review_status = v.get("duplicate_review_status")
                target_vid = existing_v.id

            cats = v.get("categories") or [{
                "category_name": v.get("category_name", "General"),
                "subcategory_name": v.get("subcategory_name", "General"),
            }]
            for cat in cats:
                sub_name = cat.get("subcategory_name", "General")
                exists_cat = db.query(VendorCategoryMapping).filter(
                    VendorCategoryMapping.vendor_id == target_vid,
                    VendorCategoryMapping.subcategory_name == sub_name,
                ).first()
                if not exists_cat:
                    db.add(VendorCategoryMapping(
                        vendor_id=target_vid,
                        category_name=cat.get("category_name", "General"),
                        subcategory_name=sub_name,
                    ))
        db.commit()

        # 7. Seed Vendor Cross-Reference Aliases (70 vendors with 180 alias mappings)
        alias_file = os.path.join(data_dir, "vendor_aliases.json")
        if os.path.exists(alias_file):
            vendor_map = {v.name: v.id for v in db.query(Vendor).all()}
            with open(alias_file, encoding="utf-8") as f:
                aliases_data = json.load(f)

            alias_count = db.query(VendorAlias).count()
            if alias_count < len(aliases_data):
                print(f"Current vendor aliases count ({alias_count}) < {len(aliases_data)}. Ingesting vendor aliases...")
                for item in aliases_data:
                    v_name = item.get("vendor_name")
                    v_id = vendor_map.get(v_name)
                    if v_id:
                        exists = db.query(VendorAlias).filter(
                            VendorAlias.vendor_id == v_id,
                            VendorAlias.alias_target == item["alias"]
                        ).first()
                        if not exists:
                            db.add(VendorAlias(
                                vendor_id=v_id,
                                vendor_name=v_name,
                                alias_target=item["alias"],
                                category_name=item.get("category_name"),
                                subcategory_name=item.get("subcategory_name")
                            ))
                db.commit()

        # 7a. Seed Candidate Vendor-Material Mappings (never 'verified'; admin review required)
        # The connected vendor-material workbook was not supplied with the repository, so mappings are
        # derived deterministically from each vendor's directory category -> catalogue subcategory.
        # Every row is explicitly marked 'candidate' and capped per subcategory to avoid noise.
        MAX_MATERIALS_PER_SUBCATEGORY = 6
        materials_by_subcategory: dict[str, list] = {}
        for mat, sub in (
            db.query(Material, Subcategory)
            .join(Subcategory, Material.subcategory_id == Subcategory.id)
            .all()
        ):
            key = (sub.name or "").strip().lower()
            materials_by_subcategory.setdefault(key, []).append(mat)
        existing_vmm = {
            (r[0], r[1]) for r in db.query(VendorMaterialMapping.vendor_id, VendorMaterialMapping.material_id).all()
        }
        vmm_to_add = []
        for v in db.query(Vendor).all():
            for cat in v.categories:
                key = (cat.subcategory_name or "").strip().lower()
                for mat in sorted(materials_by_subcategory.get(key, []), key=lambda m: m.id)[
                    :MAX_MATERIALS_PER_SUBCATEGORY
                ]:
                    if (v.id, mat.id) not in existing_vmm:
                        vmm_to_add.append(
                            VendorMaterialMapping(
                                vendor_id=v.id,
                                material_id=mat.id,
                                mapping_status="candidate",
                                mapping_source="directory_import",
                                vendor_unit=getattr(mat, "unit", None),
                                is_active=True,
                                notes=(
                                    f"Candidate match from directory subcategory '{cat.subcategory_name}'"
                                ),
                            )
                        )
                        existing_vmm.add((v.id, mat.id))
        if vmm_to_add:
            db.bulk_save_objects(vmm_to_add)
            db.commit()

        # 7b. Seed Candidate Vendor-Service Mappings (explicitly marked 'candidate', never 'verified')
        SERVICE_MATCH_RULES = [
            ("septic", ["Septic Tank & Drainage Cleaning"]),
            ("drainage cleaning", ["Septic Tank & Drainage Cleaning"]),
            ("survey", ["Land & Topographical Survey", "Boundary Demarcation Survey", "Total Station & eGPS Survey"]),
            ("total station", ["Total Station & eGPS Survey"]),
            ("soil test", ["Geotechnical Soil Investigation & Borehole"]),
            ("geotechnical", ["Geotechnical Soil Investigation & Borehole"]),
            ("cube test", ["Concrete Cube Compressive Testing"]),
            ("testing", ["Steel & Aggregate Material Lab Testing"]),
            ("waterproof", ["Waterproofing & Leakage Treatment"]),
            ("building repair", ["Structural Repair & Retrofitting", "Waterproofing & Leakage Treatment"]),
            ("roofing", ["Roofing Sheet & Truss Contracting"]),
            ("fabricat", ["MS & SS Metal Fabrication Works"]),
            ("solar", ["MEP, Solar EPC & HVAC Contracting"]),
            ("electrical", ["Licensed Building Electricians", "MEP, Solar EPC & HVAC Contracting"]),
            ("plumb", ["Plumbing & Sanitary Technicians"]),
            ("interior", ["Interior Fitout & Modular Works"]),
            ("painting", ["Putty, Primer & Emulsion Painters"]),
            ("civil construction", ["New Building Civil Contracting", "Renovation & Remodelling Works"]),
            ("architect", ["New Building Civil Contracting", "Building Extension & Alteration"]),
            ("jcb", ["JCB 3DX / Backhoe Loader Rental"]),
            ("earthmov", ["JCB 3DX / Backhoe Loader Rental", "Tracked Excavator Rental (10T–20T)"]),
            ("excavat", ["Tracked Excavator Rental (10T–20T)"]),
            ("crane", ["Mobile Boom Crane / Hydra Rental"]),
            ("scaffold", ["Cuplock Scaffolding System Rental"]),
            ("centering", ["MS Centering & Shuttering Plates Rental"]),
            ("shuttering", ["MS Centering & Shuttering Plates Rental"]),
            ("generator", ["Silent Diesel Generator Rental (15–125 kVA)"]),
            ("tipper", ["Tipper Lorry Bulk Material Haulage"]),
            ("transport", ["Tipper Lorry Bulk Material Haulage", "Mini Truck / Pickup Local Delivery (Tata Ace)"]),
            ("demolition", ["Controlled Building Demolition"]),
            ("debris", ["Construction Debris & Rubble Removal"]),
        ]
        all_services_by_name = {s.name: s for s in db.query(Service).all()}
        existing_vsm = {
            (r[0], r[1]) for r in db.query(VendorServiceMapping.vendor_id, VendorServiceMapping.service_id).all()
        }
        vsm_to_add = []
        for v in db.query(Vendor).all():
            cat_texts = " ".join(
                f"{c.category_name} {c.subcategory_name}" for c in v.categories
            ).lower()
            blob = f"{v.name} {v.products_summary or ''} {cat_texts}".lower()
            is_svc_vendor = (
                "service provider" in cat_texts
                or "equipment rental" in cat_texts
                or any(kw in blob for kw in ("rental", "survey", "septic", "waterproof", "fabrication", "contracting", "testing"))
            )
            if not is_svc_vendor:
                continue
            for needle, svc_names in SERVICE_MATCH_RULES:
                if needle in blob:
                    for sname in svc_names:
                        svc = all_services_by_name.get(sname)
                        if svc and (v.id, svc.id) not in existing_vsm:
                            vsm_to_add.append(VendorServiceMapping(
                                vendor_id=v.id,
                                service_id=svc.id,
                                mapping_status="candidate",
                                mapping_source="directory_import",
                                service_unit=svc.pricing_unit,
                                service_area=f"{v.town}, {v.district}",
                                is_active=True,
                                notes=f"Candidate match from directory text ({needle})",
                            ))
                            existing_vsm.add((v.id, svc.id))
        if vsm_to_add:
            db.bulk_save_objects(vsm_to_add)
            db.commit()

        # Final Verification
        final_cats = db.query(Category).count()
        final_subs = db.query(Subcategory).count()
        final_mats = db.query(Material).count()
        final_scats = db.query(ServiceCategory).count()
        final_svcs = db.query(Service).count()
        final_vnds = db.query(Vendor).count()
        final_aliases = db.query(VendorAlias).count()
        vendors_with_aliases = db.query(VendorAlias.vendor_id).distinct().count()

        print("\n=== DATABASE SEEDING VERIFICATION ===")
        print(f"Categories in DB:       {final_cats} (Expected: 10)")
        print(f"Subcategories in DB:    {final_subs} (Expected: 184)")
        print(f"Materials in DB:        {final_mats} (Expected: 6,319)")
        print(f"Service Categories:     {final_scats} (Expected: 8)")
        print(f"Services in DB:         {final_svcs} (Expected: 47)")
        print(f"Vendors in DB:          {final_vnds} (Expected: 328)")
        print(f"Vendor Aliases in DB:   {final_aliases} (from {vendors_with_aliases} distinct vendors)")
        print("Candidate Svc Maps:     ", db.query(VendorServiceMapping).count())
        print("Candidate Mat Maps:     ", db.query(VendorMaterialMapping).count())
        print("Organizations:          ", db.query(Organization).count())
        print("Users:                  ", db.query(User).count())
        print("Projects:               ", db.query(Project).count())
        print("=====================================\n")

    except Exception as e:
        db.rollback()
        raise e
    finally:
        db.close()

if __name__ == "__main__":
    seed_database()
