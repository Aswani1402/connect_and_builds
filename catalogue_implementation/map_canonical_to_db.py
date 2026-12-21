import csv
import json
import os
import sqlite3
import re
from collections import defaultdict

BASE = os.path.dirname(__file__)
ROOT_DB = r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds\nanjilbuilds.db'


def norm(s):
    s = str(s or '').strip().lower().replace('&', ' and ')
    s = re.sub(r"[^a-z0-9\s/\-\.()]+", ' ', s)
    return re.sub(r'\s+', ' ', s).strip()


con = sqlite3.connect('file:' + ROOT_DB + '?mode=ro', uri=True)
cur = con.cursor()
cur.execute("""
select m.id, m.name, m.spec, m.unit, m.category_id, m.subcategory_id, c.name, s.name
from materials m
join material_categories c on c.id = m.category_id
join material_subcategories s on s.id = m.subcategory_id
""")
db_rows = cur.fetchall()
con.close()

db_by_ctx = defaultdict(list)
for r in db_rows:
    mid, name, spec, unit, cat_id, sub_id, cat, sub = r
    key = (norm(cat), norm(sub), norm(name))
    db_by_ctx[key].append({
        'material_id': mid, 'name': name, 'spec': spec or '', 'unit': unit or '',
        'category_id': cat_id, 'subcategory_id': sub_id, 'category': cat, 'subcategory': sub,
    })

canon_path = os.path.join(BASE, 'catalogue_canonical_materials.csv')
out = []
matched = 0
multi = 0
unmatched = 0
with open(canon_path, newline='', encoding='utf-8') as f:
    for row in csv.DictReader(f):
        key = (norm(row['category']), norm(row['subcategory']), norm(row['canonical_material_name']))
        cands = db_by_ctx.get(key, [])
        status = 'unmatched_new_canonical_candidate'
        material_id = ''
        cat_id = ''
        sub_id = ''
        db_name = ''
        db_spec = ''
        db_unit = ''
        cand_count = len(cands)
        if len(cands) == 1:
            c = cands[0]
            status = 'matched_unique_preserve_id'
            material_id = c['material_id']
            cat_id = c['category_id']
            sub_id = c['subcategory_id']
            db_name = c['name']
            db_spec = c['spec']
            db_unit = c['unit']
            matched += 1
        elif len(cands) > 1:
            status = 'matched_multiple_manual_review'
            material_id = '|'.join(c['material_id'] for c in cands)
            db_name = '|'.join(c['name'] for c in cands)
            db_spec = '|'.join(c['spec'] for c in cands)
            db_unit = '|'.join(c['unit'] for c in cands)
            cat_id = '|'.join(c['category_id'] for c in cands)
            sub_id = '|'.join(c['subcategory_id'] for c in cands)
            multi += 1
        else:
            unmatched += 1
        out.append({
            'canonical_material_id': row['canonical_material_id'],
            'category': row['category'],
            'subcategory': row['subcategory'],
            'canonical_material_name': row['canonical_material_name'],
            'normalized_key': row['normalized_key'],
            'existing_db_material_id': material_id,
            'existing_db_category_id': cat_id,
            'existing_db_subcategory_id': sub_id,
            'existing_db_name': db_name,
            'existing_db_spec': db_spec,
            'existing_db_unit': db_unit,
            'db_match_count': cand_count,
            'mapping_status': status,
            'id_preservation_rule': 'preserve_existing_material_id_when_matched_unique; do_not_create_duplicate; manual_review_when_multiple',
        })

fieldnames = list(out[0].keys()) if out else []
with open(os.path.join(BASE, 'catalogue_db_material_mapping.csv'), 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=fieldnames)
    w.writeheader()
    w.writerows(out)

summary = {
    'total_canonical': len(out),
    'matched_unique': matched,
    'matched_multiple_manual_review': multi,
    'unmatched_new_canonical_candidate': unmatched,
}
with open(os.path.join(BASE, 'db_mapping_summary.json'), 'w', encoding='utf-8') as f:
    json.dump(summary, f, indent=2)
print(json.dumps(summary, indent=2))
