import sqlite3, json, hashlib, os, datetime

out = {"generated_at": datetime.datetime.now().isoformat(), "dbs": {}}
for label, p in [
    ('root', r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds\nanjilbuilds.db'),
    ('apps', r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds\apps\nanjilbuilds.db'),
]:
    item = {"path": p, "exists": os.path.exists(p)}
    if os.path.exists(p):
        b = open(p, 'rb').read()
        item["sha256"] = hashlib.sha256(b).hexdigest().upper()
        item["size"] = len(b)
        con = sqlite3.connect('file:' + p + '?mode=ro', uri=True)
        cur = con.cursor()
        names = [r[0] for r in cur.execute("select name from sqlite_master where type='table'").fetchall()]
        counts = {}
        for t in [
            'material_categories', 'material_subcategories', 'materials', 'material_aliases',
            'vendors', 'vendor_materials', 'vendor_product_listings', 'vendor_service_mappings',
            'requirement_line_items', 'rfq_line_items', 'quote_line_items', 'purchase_order_items',
            'saved_materials', 'purchase_requirements', 'rfqs', 'quotes', 'purchase_orders',
        ]:
            counts[t] = cur.execute(f'select count(*) from "{t}"').fetchone()[0] if t in names else None
        if 'materials' in names:
            cols = [r[1] for r in cur.execute("pragma table_info(materials)").fetchall()]
            counts['materials_columns'] = cols
            counts['materials_distinct_category_id'] = cur.execute('select count(distinct category_id) from materials').fetchone()[0]
            counts['materials_distinct_subcategory_id'] = cur.execute('select count(distinct subcategory_id) from materials').fetchone()[0]
            counts['materials_distinct_name_norm'] = cur.execute("select count(distinct lower(trim(name))) from materials").fetchone()[0]
        if 'material_aliases' in names:
            counts['material_aliases_distinct_material_id'] = cur.execute('select count(distinct material_id) from material_aliases').fetchone()[0]
        item['counts'] = counts
        con.close()
    out['dbs'][label] = item

with open(os.path.join(os.path.dirname(__file__), 'db_counts.json'), 'w', encoding='utf-8') as f:
    json.dump(out, f, indent=2)
print('ok')
