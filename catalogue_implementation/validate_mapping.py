import csv
import json
import os
import sqlite3
from collections import Counter

BASE = os.path.dirname(__file__)
ROOT_DB = r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds\nanjilbuilds.db'


def n(s):
    return ' '.join(str(s or '').strip().lower().split())


rows = list(csv.DictReader(open(os.path.join(BASE, 'catalogue_db_material_mapping.csv'), encoding='utf-8', newline='')))
canon = {r['canonical_material_id']: r for r in csv.DictReader(open(os.path.join(BASE, 'catalogue_canonical_materials.csv'), encoding='utf-8', newline=''))}

con = sqlite3.connect('file:' + ROOT_DB + '?mode=ro', uri=True)
cur = con.cursor()
cur.execute("""
select m.id,m.name,m.spec,m.unit,m.category_id,m.subcategory_id,c.name,s.name
from materials m join material_categories c on c.id=m.category_id join material_subcategories s on s.id=m.subcategory_id
""")
db = {r[0]: {'id': r[0], 'name': r[1], 'spec': r[2] or '', 'unit': r[3] or '', 'category_id': r[4], 'subcategory_id': r[5], 'category': r[6], 'subcategory': r[7]} for r in cur.fetchall()}
cur.execute("select material_id, count(*) from requirement_line_items where material_id is not null and material_id!='' group by material_id")
req_refs = dict(cur.fetchall())
con.close()

canon_ids = [r['canonical_material_id'] for r in rows]
mat_ids = [r['existing_db_material_id'] for r in rows if r['existing_db_material_id']]
status = Counter(r['mapping_status'] for r in rows)
dbid_counts = Counter(mat_ids)
dups = {k: v for k, v in dbid_counts.items() if v > 1}
mapped_db = set(mat_ids)
unmapped_db = [k for k in db.keys() if k not in mapped_db]

mismatches = []
for r in rows:
    mid = r['existing_db_material_id']
    if not mid or mid not in db:
        continue
    d = db[mid]
    issues = []
    if n(r['category']) != n(d['category']): issues.append('category')
    if n(r['subcategory']) != n(d['subcategory']): issues.append('subcategory')
    if n(r['canonical_material_name']) != n(d['name']): issues.append('name')
    if issues:
        mismatches.append({
            'canonical_material_id': r['canonical_material_id'],
            'material_id': mid,
            'issues': ';'.join(issues),
            'canon_category': r['category'], 'db_category': d['category'],
            'canon_subcategory': r['subcategory'], 'db_subcategory': d['subcategory'],
            'canon_name': r['canonical_material_name'], 'db_name': d['name'],
            'db_spec': d['spec'], 'db_unit': d['unit'],
            'req_line_item_refs': req_refs.get(mid, 0),
        })

# write exceptions
out_path = os.path.join(BASE, 'catalogue_mapping_exceptions.csv')
fields = ['canonical_material_id','material_id','issues','canon_category','db_category','canon_subcategory','db_subcategory','canon_name','db_name','db_spec','db_unit','req_line_item_refs']
with open(out_path, 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=fields)
    w.writeheader()
    for r in mismatches:
        w.writerow(r)

summary = {
    'mapping_rows': len(rows),
    'unique_canonical_ids': len(set(canon_ids)),
    'duplicate_canonical_ids': len(canon_ids) - len(set(canon_ids)),
    'unique_db_material_ids': len(set(mat_ids)),
    'duplicate_db_material_ids': len(mat_ids) - len(set(mat_ids)),
    'db_ids_mapped_more_than_once': len(dups),
    'db_materials_not_mapped': len(unmapped_db),
    'status_counts': dict(status),
    'matched_with_mismatches': len(mismatches),
    'unmatched_rows': len([r for r in rows if r['mapping_status'] != 'matched_unique_preserve_id']),
    'req_line_item_material_refs_total': sum(req_refs.values()),
    'req_line_item_refs_covered_by_mapped_materials': sum(req_refs.get(mid, 0) for mid in mapped_db),
}
with open(os.path.join(BASE, 'mapping_validation_summary.json'), 'w', encoding='utf-8') as f:
    json.dump(summary, f, indent=2)
print(json.dumps(summary, indent=2))
