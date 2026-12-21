import csv
import json
import os

BASE = os.path.dirname(__file__)
SCRATCH = r"C:\Users\ASWINI~1\AppData\Local\Temp\commandcode\C--Users-Aswini-Ayappan-OneDrive-Desktop-najil-builds\fbf79432-3f6a-47c4-b911-c0ece97c2e59\scratchpad\cat"


def read(name):
    with open(os.path.join(SCRATCH, name), newline='', encoding='utf-8') as f:
        return list(csv.DictReader(f))


def write(name, fieldnames, rows):
    with open(os.path.join(BASE, name), 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        w.writerows(rows)


bf = read('Brand_Family_Map.csv')
brand_rows = []
for i, r in enumerate(bf, start=2):
    brands = (r.get('Candidate brands / manufacturers / sourcing route') or '').split(';')
    for b in brands:
        b = b.strip()
        if not b:
            continue
        brand_rows.append({
            'source_sheet': 'Brand Family Map',
            'source_row': i,
            'material_family': (r.get('Material family') or '').strip(),
            'matching_terms': (r.get('Matching terms (review, not automatic rule)') or '').strip(),
            'brand_or_manufacturer': b,
            'evidence_status': (r.get('Evidence status') or 'Needs Verification').strip(),
            'verification_status': 'Needs Verification',
            'mapping_guardrail': (r.get('Mapping guardrail') or '').strip(),
            'reference_urls': (r.get('Reference URLs') or '').strip(),
            'notes': 'Candidate family-level mapping only; do not auto-attach to every material in family. No fabricated product/SKU/spec.',
        })
write('catalogue_brands.csv',
      ['source_sheet', 'source_row', 'material_family', 'matching_terms', 'brand_or_manufacturer', 'evidence_status', 'verification_status', 'mapping_guardrail', 'reference_urls', 'notes'],
      brand_rows)

pe = read('Product_Evidence.csv')
prod_rows = []
for i, r in enumerate(pe, start=2):
    ev = (r.get('Evidence status') or '').strip()
    status = 'Verified' if ev.lower().startswith('verified') else ('Partially Verified' if 'partially' in ev.lower() else 'Needs Verification')
    prod_rows.append({
        'source_sheet': 'Product Evidence',
        'source_row': i,
        'material_family': (r.get('Material family') or '').strip(),
        'brand_or_manufacturer': (r.get('Brand/manufacturer') or '').strip(),
        'product_or_model': (r.get('Exact product / product line evidenced') or '').strip(),
        'variant_or_spec_evidence': (r.get('Variant/specification evidenced by source') or '').strip(),
        'evidence_status': ev,
        'verification_status': status,
        'what_remains_before_orderable_sku': (r.get('What remains before orderable SKU') or '').strip(),
        'source_url': (r.get('Source URL') or '').strip(),
        'notes': 'Workbook evidence only; no invented specs/SKUs/availability.',
    })
write('catalogue_products.csv',
      ['source_sheet', 'source_row', 'material_family', 'brand_or_manufacturer', 'product_or_model', 'variant_or_spec_evidence', 'evidence_status', 'verification_status', 'what_remains_before_orderable_sku', 'source_url', 'notes'],
      prod_rows)

vt = read('Variant_Attribute_Templates.csv')
var_rows = []
for i, r in enumerate(vt, start=2):
    var_rows.append({
        'source_sheet': 'Variant Attribute Templates',
        'source_row': i,
        'material_family': (r.get('Material family') or '').strip(),
        'required_orderable_attributes': (r.get('Required orderable attributes to capture') or '').strip(),
        'orderable_hierarchy_example': (r.get('Orderable hierarchy example') or '').strip(),
        'orderable_variant_status': 'template_only_needs_verified_product_and_sku',
        'verification_status': 'Needs Verification',
        'notes': 'Template defines required attributes; actual orderable variant requires verified product/SKU evidence.',
    })
write('catalogue_orderable_variants.csv',
      ['source_sheet', 'source_row', 'material_family', 'required_orderable_attributes', 'orderable_hierarchy_example', 'orderable_variant_status', 'verification_status', 'notes'],
      var_rows)

write('catalogue_product_evidence.csv',
      ['source_sheet', 'source_row', 'material_family', 'brand_or_manufacturer', 'product_or_model', 'variant_or_spec_evidence', 'evidence_status', 'verification_status', 'what_remains_before_orderable_sku', 'source_url', 'notes'],
      prod_rows)

ver = []
for r in brand_rows:
    ver.append({'entity_type': 'brand_candidate', 'entity_name': r['brand_or_manufacturer'], 'material_family': r['material_family'], 'verification_status': r['verification_status'], 'evidence_url': r['reference_urls'], 'notes': r['notes']})
for r in prod_rows:
    ver.append({'entity_type': 'product_evidence', 'entity_name': r['product_or_model'], 'material_family': r['material_family'], 'verification_status': r['verification_status'], 'evidence_url': r['source_url'], 'notes': r['what_remains_before_orderable_sku']})
for r in var_rows:
    ver.append({'entity_type': 'orderable_variant_template', 'entity_name': r['material_family'], 'material_family': r['material_family'], 'verification_status': r['verification_status'], 'evidence_url': '', 'notes': r['notes']})
write('catalogue_verification_status.csv',
      ['entity_type', 'entity_name', 'material_family', 'verification_status', 'evidence_url', 'notes'],
      ver)

summary = {
    'brand_candidate_rows': len(brand_rows),
    'product_evidence_rows': len(prod_rows),
    'variant_template_rows': len(var_rows),
    'verification_rows': len(ver),
    'notes': [
        'Brands/products/variants are workbook-derived and evidence-linked where available; no fabricated SKUs/specs.',
        'Brand Family Map is family-level candidate mapping only (not auto-attached to every material).',
        'Most rows remain Needs Verification until per-product official evidence is captured.',
    ],
}
with open(os.path.join(BASE, 'catalogue_evidence_summary.json'), 'w', encoding='utf-8') as f:
    json.dump(summary, f, indent=2)
print(json.dumps(summary, indent=2))
