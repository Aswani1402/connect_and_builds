
import os, tempfile, shutil, json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = Path(tempfile.mkdtemp(prefix='nb_phase1_sel_'))
DB = TMP / 'test.db'
DB_URL = f"sqlite:///{DB.as_posix()}"
for k in ["DATABASE_URL","DATABASE_URL_UNPOOLED","DIRECT_URL","POSTGRES_URL","POSTGRES_URL_NON_POOLING","NEON_DATABASE_URL","NEON_POSTGRES_URL"]:
    os.environ[k] = DB_URL
os.environ.setdefault('JWT_SECRET_KEY','test_secret_1234567890')
os.environ.setdefault('SECRET_KEY','test_secret_1234567890')
os.environ.setdefault('ENVIRONMENT','test')

sys.path.insert(0, str(ROOT))
os.chdir(ROOT)

from alembic.config import Config
from alembic import command
cfg = Config(str(ROOT/'packages/db/alembic.ini'))
cfg.set_main_option('script_location', str(ROOT/'packages/db/alembic'))
cfg.set_main_option('sqlalchemy.url', DB_URL)
command.upgrade(cfg,'head')

from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.session import SessionLocal
from packages.db.models import Organization, User, Material, Category, Subcategory
from packages.db.models.catalogue_hierarchy import Brand, CatalogueProduct, CatalogueProductVariant, CatalogueOrderableVariant
from apps.api.src.core.security import hash_password, create_access_token

client = TestClient(app)
results = []

def rec(name, ok, detail=""):
    results.append({"name":name,"ok":ok,"detail":detail})
    print(("PASS" if ok else "FAIL") + " " + name + (" :: " + detail if detail else ""))

def auth_headers():
    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.id=='org_t').first()
        if not org:
            org = Organization(id='org_t', name='Test Builder', slug='test-builder', org_type='builder', is_active=True)
            db.add(org); db.flush()
        user = db.query(User).filter(User.email=='buyer@test.local').first()
        if not user:
            user = User(id='usr_t', org_id=org.id, full_name='Buyer', email='buyer@test.local', phone='9000000001',
                        hashed_password=hash_password('Pass@12345'), role='buyer', is_active=True, token_version=0)
            db.add(user); db.commit()
        token = create_access_token({'sub':user.id,'org_id':org.id,'role':user.role,'org_type':'builder'})
        return {'Authorization': f'Bearer {token}'}
    finally:
        db.close()

headers = auth_headers()

db = SessionLocal()
cat = db.query(Category).filter(Category.id=='cat_t').first()
if not cat:
    cat = Category(id='cat_t', name='TestCat', slug='testcat')
    db.add(cat); db.flush()
sub = db.query(Subcategory).filter(Subcategory.id=='sub_t').first()
if not sub:
    sub = Subcategory(id='sub_t', category_id=cat.id, name='TestSub', slug='testsub')
    db.add(sub); db.flush()
mat = db.query(Material).filter(Material.id=='mat_1').first()
if not mat:
    mat = Material(id='mat_1', name='Cement OPC 43', material_code='CEM001', unit='Bag', category_id=cat.id, subcategory_id=sub.id, is_active=True)
    db.add(mat); db.flush()
mat2 = db.query(Material).filter(Material.id=='mat_2').first()
if not mat2:
    mat2 = Material(id='mat_2', name='Steel TMT', material_code='STL001', unit='Kg', category_id=cat.id, subcategory_id=sub.id, is_active=True)
    db.add(mat2); db.flush()
mat_id, mat_name, mat_unit = mat.id, mat.name, (mat.unit or 'Bag')
mat2_id, mat2_name, mat2_unit = mat2.id, mat2.name, (mat2.unit or 'Kg')

brand = Brand(id='brd_1', name='TestBrand', normalized_name='testbrand', slug='testbrand', is_active=True, verification_status='verified')
db.add(brand); db.flush()
brand_id = brand.id
prod = CatalogueProduct(id='prd_1', material_id=mat_id, brand_id=brand_id, name='Cement OPC 43 Grade', normalized_name='cement opc 43 grade', is_active=True, verification_status='verified')
db.add(prod); db.flush()
var = CatalogueProductVariant(id='var_1', product_id='prd_1', variant_name='50kg Bag', normalized_variant_name='50kg bag', is_active=True, verification_status='verified')
db.add(var); db.flush()
ov = CatalogueOrderableVariant(id='ovr_1', product_id='prd_1', variant_id='var_1', material_id=mat_id, display_label='TestBrand Cement OPC 43 50kg', normalized_label='testbrand cement opc 43 50kg', is_active=True, is_orderable=True, verification_status='verified')
db.add(ov)
# unverified/non-orderable candidate
prod2 = CatalogueProduct(id='prd_2', material_id=mat_id, brand_id=brand_id, name='Candidate Product', normalized_name='candidate product', is_active=True, verification_status='needs_verification')
db.add(prod2); db.flush()
var2 = CatalogueProductVariant(id='var_2', product_id='prd_2', variant_name='Candidate', normalized_variant_name='candidate', is_active=True, verification_status='needs_verification')
db.add(var2); db.flush()
ov2 = CatalogueOrderableVariant(id='ovr_2', product_id=prod2.id, variant_id=var2.id, material_id=mat_id, display_label='Candidate OV', normalized_label='candidate ov', is_active=True, is_orderable=False, verification_status='needs_verification')
db.add(ov2)
# discontinued / inactive
db.add(CatalogueProduct(id='prd_3', material_id=mat_id, brand_id=brand_id, name='Discontinued', normalized_name='discontinued', is_active=True, verification_status='discontinued'))
db.add(CatalogueProduct(id='prd_4', material_id=mat_id, brand_id=brand_id, name='Inactive', normalized_name='inactive', is_active=False, verification_status='verified'))
brand2 = Brand(id='brd_2', name='OtherBrand', normalized_name='otherbrand', slug='otherbrand', is_active=True, verification_status='verified')
db.add(brand2)
db.commit()

prod_id='prd_1'; var_id='var_1'; ov_id='ovr_1'
prod2_id='prd_2'; var2_id='var_2'; ov2_id='ovr_2'
prod3_id='prd_3'; prod4_id='prd_4'; brand2_id='brd_2'
db.close()


def post_req(items, title='T'):
    return client.post('/api/v1/procurement/requirements', json={'title':title,'delivery_address':'Site','items':items}, headers=headers)

# 1 valid selection
r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,
               'brand_id':brand_id,'product_id':prod_id,'product_variant_id':var_id,'orderable_variant_id':ov_id,
               'selected_product_label':'TestBrand Cement OPC 43','selected_variant_label':'50kg Bag'}], 'valid')
ok = r.status_code in (200,201)
body = r.json() if r.content else {}
rid = body.get('id') or body.get('requirement_id')
rec('valid_selection_requirement_create', ok, f'status={r.status_code} id={rid}')
if ok:
    g = client.get(f'/api/v1/procurement/requirements/{rid}', headers=headers)
    items = (g.json().get('items') or g.json().get('line_items') or []) if g.status_code==200 else []
    it = items[0] if items else {}
    rec('selection_fields_persisted_on_requirement', g.status_code==200 and it.get('product_id')==prod_id and it.get('orderable_variant_id')==ov_id and it.get('selected_product_label')=='TestBrand Cement OPC 43' and it.get('selected_variant_label')=='50kg Bag', f'get={g.status_code} product_id={it.get("product_id")} ov={it.get("orderable_variant_id")} label={it.get("selected_product_label")}')
else:
    rec('selection_fields_persisted_on_requirement', False, f'skipped create failed: {r.text[:200]}')

# 2 legacy material-only
r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':2,'unit':mat_unit}],'legacy')
ok = r.status_code in (200,201)
body=r.json() if r.content else {}
rid2 = body.get('id') or body.get('requirement_id')
rec('legacy_material_only_requirement', ok, f'status={r.status_code} id={rid2}')
if ok:
    g=client.get(f'/api/v1/procurement/requirements/{rid2}', headers=headers)
    items=(g.json().get('items') or g.json().get('line_items') or []) if g.status_code==200 else []
    it=items[0] if items else {}
    rec('legacy_null_selection_preserved', g.status_code==200 and it.get('product_id') is None and it.get('orderable_variant_id') is None, f'product_id={it.get("product_id")} ov={it.get("orderable_variant_id")}')
else:
    rec('legacy_null_selection_preserved', False, f'skipped create failed: {r.text[:200]}')

# 3 invalid relations
r = post_req([{'material_id':mat2_id,'material_name':mat2_name,'subcategory_name':'General','quantity':1,'unit':mat2_unit,'product_id':prod_id}],'mismatch')
rec('product_material_mismatch_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':prod_id,'product_variant_id':var2_id}],'badvar')
rec('variant_product_mismatch_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':prod_id,'product_variant_id':var_id,'orderable_variant_id':ov2_id}],'badov')
rec('orderable_variant_mismatch_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':prod4_id}],'inactive')
rec('inactive_product_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':prod3_id}],'disc')
rec('discontinued_product_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':prod2_id,'product_variant_id':var2_id,'orderable_variant_id':ov2_id}],'unverified')
rec('unverified_nonorderable_variant_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'brand_id':brand2_id,'product_id':prod_id}],'brandmismatch')
rec('brand_product_mismatch_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')

r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':1,'unit':mat_unit,'product_id':'prd_missing'}],'missing')
rec('unknown_product_rejected', r.status_code==400, f'status={r.status_code} body={r.text[:180]}')


# --- Real RFQ -> invite -> vendor quote HTTP E2E (disposable DB) ---
try:
    from packages.db.models import Requirement, RequirementLineItem, RFQ, RFQLineItem, RFQVendorInvitation, Vendor, Quote, QuoteLineItem
    from apps.api.src.core.security import create_access_token as _cat, create_vendor_invite_token
    from urllib.parse import quote as _urlq

    db=SessionLocal()
    # vendor org/user/vendor
    vorg = Organization(id='org_v', name='Vendor Org', slug='vendor-org', org_type='vendor', is_active=True)
    db.add(vorg); db.flush()
    vuser = User(id='usr_v', org_id=vorg.id, full_name='Vendor User', email='vendor@test.local', phone='9000000002',
                 hashed_password=hash_password('Pass@12345'), role='vendor', is_active=True, token_version=0)
    db.add(vuser); db.flush()
    vendor = Vendor(id='vnd_1', org_id=vorg.id, name='Test Vendor', phone='9000000002', contact_person='Vendor User',
                    address='Addr', raw_town='Nagercoil', town='Nagercoil', pincode='629001', district='Kanyakumari', state='Tamil Nadu',
                    products_summary='cement', source_url=None, verification_status='verified', trust_level='medium',
                    is_verified=True, whatsapp_opt_in=False, is_active=True, is_public_directory=True, lead_origin='manual',
                    duplicate_review_status='none')
    db.add(vendor); db.commit()

    vtok = _cat({'sub':vuser.id,'org_id':vorg.id,'role':vuser.role,'org_type':'vendor'})
    vheaders = {'Authorization': f'Bearer {vtok}'}

    # 1) builder creates requirement with catalogue selection (real HTTP)
    r = post_req([{'material_id':mat_id,'material_name':mat_name,'subcategory_name':'General','quantity':10,'unit':mat_unit,
                   'brand_id':brand_id,'product_id':prod_id,'product_variant_id':var_id,'orderable_variant_id':ov_id,
                   'selected_product_label':'TestBrand Cement OPC 43','selected_variant_label':'50kg Bag'}], 'e2e')
    rec('e2e_requirement_created_http', r.status_code in (200,201), f'status={r.status_code}')
    req_body=r.json() if r.content else {}
    e2e_req_id = req_body.get('id') or req_body.get('requirement_id')

    # 2) builder creates RFQ (real HTTP)
    rfq_payload = {'requirement_id': e2e_req_id, 'title': 'E2E RFQ', 'delivery_address':'Site', 'vendor_ids':[vendor.id], 'eligibility_mode':'invite_only'}
    rfq_resp = client.post('/api/v1/procurement/rfqs', json=rfq_payload, headers=headers)
    rec('e2e_rfq_created_http', rfq_resp.status_code in (200,201), f'status={rfq_resp.status_code} body={rfq_resp.text[:260]}')
    rfq_body = rfq_resp.json() if rfq_resp.content else {}
    rfq_id = rfq_body.get('id') or rfq_body.get('rfq_id')
    rfq_number = rfq_body.get('rfq_number')

    # ensure invitation exists (create endpoint may have created it; be explicit if needed)
    db=SessionLocal()
    inv = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id==rfq_id, RFQVendorInvitation.vendor_id==vendor.id).first()
    if not inv and rfq_id:
        inv = RFQVendorInvitation(rfq_id=rfq_id, vendor_id=vendor.id, status='invited')
        db.add(inv); db.commit()
    # get rfq line item requirement_line_item_id
    rfq_li = db.query(RFQLineItem).filter(RFQLineItem.rfq_id==rfq_id).first()
    rli_id = rfq_li.requirement_line_item_id if rfq_li else None
    db.close()

    # 3) vendor accesses public form with signed invite token (real HTTP)
    invite_token = create_vendor_invite_token(rfq_id, vendor.id)
    form = client.get(f'/api/v1/procurement/public-form/{rfq_id}?t={_urlq(invite_token, safe="")}')
    form_json = form.json() if form.content else {}
    rec('e2e_vendor_invite_form_access_http', form.status_code==200 and (form_json.get('can_submit') is True), f'status={form.status_code} can_submit={form_json.get("can_submit")} reason={form_json.get("token_warning")}')

    # 4) vendor submits quotation via signed token (real HTTP) - NO selection fields (schema forbids)
    quote_payload = {
        'rfq_id': rfq_id,
        'vendor_id': vendor.id,
        'invite_token': invite_token,
        'valid_until': '2026-12-31',
        'payment_terms': '30 days net',
        'delivery_timeline': '7 days',
        'delivery_paise': 5000,
        'notes': 'e2e quote',
        'items': [{
            'requirement_line_item_id': rli_id,
            'material_name': mat_name,
            'brand': 'VendorBrandIgnoredBySelectionLock',
            'quantity': 10,
            'unit': mat_unit,
            'unit_price_paise': 12345,
            'tax_rate_bps': 1800,
            'tax_source': 'vendor_declared',
            'tax_notes': 'gst'
        }]
    }
    qsub = client.post('/api/v1/procurement/quotes', json=quote_payload)
    qbody = qsub.json() if qsub.content else {}
    quote_id = qbody.get('id') or qbody.get('quote_id')
    rec('e2e_vendor_quote_submit_http', qsub.status_code in (200,201), f'status={qsub.status_code} quote_id={quote_id} body={qsub.text[:260]}')

    # 5) vendor cannot override selection by submitting forged selection fields (real HTTP, schema forbid + server guard)
    bad_payload = dict(quote_payload)
    bad_payload['items'] = [dict(quote_payload['items'][0], product_id='prd_BAD', orderable_variant_id='ovr_BAD', selected_product_label='BAD', selected_variant_label='BAD')]
    bad = client.post('/api/v1/procurement/quotes', json=bad_payload)
    rec('e2e_vendor_cannot_override_selection_fields_rejected', bad.status_code in (400,422), f'status={bad.status_code} body={bad.text[:260]}')

    # 6) builder retrieves quote/comparison and selection is locked/preserved
    comp = client.get(f'/api/v1/procurement/rfqs/{rfq_id}/quotes', headers=headers)
    comp_ok = False
    comp_detail = f'status={comp.status_code}'
    if comp.status_code==200:
        cj = comp.json()
        def _walk(x):
            if isinstance(x, dict):
                yield x
                for v in x.values():
                    yield from _walk(v)
            elif isinstance(x, list):
                for v in x:
                    yield from _walk(v)
        found=False
        for d in _walk(cj):
            if d.get('orderable_variant_id') == ov_id and d.get('product_id') == prod_id:
                found=True
                comp_ok = (d.get('selected_product_label')=='TestBrand Cement OPC 43' and d.get('selected_variant_label')=='50kg Bag')
                comp_detail = f'found selection in comparison product_id={d.get("product_id")} ov={d.get("orderable_variant_id")} label={d.get("selected_product_label")} variant={d.get("selected_variant_label")}'
                break
        if not found:
            comp_detail = 'selection fields not found in comparison payload'
    rec('e2e_quote_retrieval_preserves_locked_selection', comp_ok, comp_detail)

    # 7) persisted quote row keeps locked selection (DB evidence)
    db=SessionLocal()
    qli = db.query(QuoteLineItem).filter(QuoteLineItem.quote_id==quote_id).first() if quote_id else None
    db_ok = bool(qli and qli.product_id==prod_id and qli.product_variant_id==var_id and qli.orderable_variant_id==ov_id and qli.selected_product_label=='TestBrand Cement OPC 43' and qli.selected_variant_label=='50kg Bag')
    rec('e2e_quote_persisted_locked_selection_db', db_ok, f'product_id={getattr(qli,"product_id",None)} variant_id={getattr(qli,"product_variant_id",None)} ov={getattr(qli,"orderable_variant_id",None)} label={getattr(qli,"selected_product_label",None)}')
    # 8) legitimate pricing preserved
    price_ok = bool(qli and int(qli.quantity)==10 and int(qli.unit_price_paise)==12345 and int(qli.tax_rate_bps)==1800 and (qli.tax_notes=='gst') and int(qli.tax_paise) > 0)
    rec('e2e_quote_pricing_and_fields_preserved', price_ok, f'qty={getattr(qli,"quantity",None)} unit_price={getattr(qli,"unit_price_paise",None)} tax_bps={getattr(qli,"tax_rate_bps",None)} tax_paise={getattr(qli,"tax_paise",None)} notes={getattr(qli,"tax_notes",None)}')

    from packages.db.models import Project, PurchaseOrderItem
    proj = None
    req_row = db.query(Requirement).filter(Requirement.id == e2e_req_id).first() if e2e_req_id else None
    if req_row and req_row.project_id:
        proj = db.query(Project).filter(Project.id == req_row.project_id).first()
    if not proj:
        proj = Project(
            id='prj_phase1_e2e', org_id=org_t, name='Phase1 E2E Project', project_code='PRJ-PHASE1-E2E',
            site_address='Test Site', town='Test Town', pincode='000000', budget_paise=0, status='active'
        )
        db.add(proj)
        db.flush()
        if req_row:
            req_row.project_id = proj.id
        db.commit()

    award = client.post(f'/api/v1/procurement/quotes/{quote_id}/award', json={'notes': 'phase1 e2e award'}, headers=headers)
    award_body = award.json() if award.content else {}
    po_id = award_body.get('po_id') or award_body.get('id')
    po_ok = False
    po_detail = f'award status={award.status_code} body={award.text[:240]}'
    if award.status_code in (200, 201) and po_id:
        pod = client.get(f'/api/v1/procurement/purchase-orders/{po_id}', headers=headers)
        pj = pod.json() if pod.status_code == 200 else {}
        po_items = pj.get('items') or []
        po_it = po_items[0] if po_items else {}
        api_po_ok = (
            pod.status_code == 200 and
            po_it.get('material_id') == mat_id and
            po_it.get('product_id') == prod_id and
            po_it.get('product_variant_id') == var_id and
            po_it.get('orderable_variant_id') == ov_id and
            po_it.get('selected_product_label') == 'TestBrand Cement OPC 43' and
            po_it.get('selected_variant_label') == '50kg Bag'
        )
        db.expire_all()
        po_row = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po_id).first()
        db_po_ok = bool(
            po_row and po_row.material_id == mat_id and po_row.product_id == prod_id and
            po_row.product_variant_id == var_id and po_row.orderable_variant_id == ov_id and
            po_row.selected_product_label == 'TestBrand Cement OPC 43' and
            po_row.selected_variant_label == '50kg Bag'
        )
        po_ok = api_po_ok and db_po_ok
        po_detail = (
            f'po_get={pod.status_code} po_id={po_id} api_ok={api_po_ok} db_ok={db_po_ok} '
            f'material_id={po_it.get("material_id")} product_id={po_it.get("product_id")} '
            f'variant_id={po_it.get("product_variant_id")} ov={po_it.get("orderable_variant_id")} '
            f'label={po_it.get("selected_product_label")}/{po_it.get("selected_variant_label")}'
        )
    rec('e2e_award_creates_po_and_preserves_selection', po_ok, po_detail)
    db.close()
except Exception as e:
    import traceback
    rec('e2e_rfq_quote_flow_exception', False, traceback.format_exc()[-800:])

passed = sum(1 for r in results if r['ok'])
failed = sum(1 for r in results if not r['ok'])
summary = {'passed':passed,'failed':failed,'total':len(results),'results':results}
out = ROOT/'catalogue_implementation'/'phase1_selection_test_results.json'
out.write_text(json.dumps(summary, indent=2), encoding='utf-8')
print('SUMMARY', passed, 'passed', failed, 'failed', 'total', len(results))
shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if failed else 0)
