from pathlib import Path

p = Path(r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds_catalogue_implementation\catalogue_implementation\import_catalogue.py')
s = p.read_text(encoding='utf-8')

old = '''def upsert(cur, table, key_cols, data, cols_cache):
    cols = cols_cache.setdefault(table, table_cols(cur, table))
    data = {k: v for k, v in data.items() if k in cols}
    keys = {k: data[k] for k in key_cols}
    where = " AND ".join([f"{k}=?" for k in key_cols])
    cur.execute(f"SELECT rowid FROM {table} WHERE {where}", [keys[k] for k in key_cols])
    row = cur.fetchone()
    if row:
        set_cols = [k for k in data.keys() if k not in key_cols and k not in ("created_at",)]
        if set_cols:
            cur.execute(
                f"UPDATE {table} SET {', '.join([f'{k}=?' for k in set_cols])} WHERE {where}",
                [data[k] for k in set_cols] + [keys[k] for k in key_cols],
            )
        return "updated"
    colnames = list(data.keys())
    cur.execute(
        f"INSERT INTO {table} ({', '.join(colnames)}) VALUES ({', '.join(['?'] * len(colnames))})",
        [data[k] for k in colnames],
    )
    return "inserted"'''
new = r'''def upsert(cur, table, key_cols, data, cols_cache):
    cols = cols_cache.setdefault(table, table_cols(cur, table))
    data = {k: v for k, v in data.items() if k in cols}
    keys = {k: data[k] for k in key_cols}
    where_parts = []
    params = []
    for k in key_cols:
        v = keys[k]
        if v is None:
            where_parts.append(f"{k} IS NULL")
        else:
            where_parts.append(f"{k}=?")
            params.append(v)
    where = " AND ".join(where_parts)
    cur.execute(f"SELECT rowid FROM {table} WHERE {where}", params)
    row = cur.fetchone()
    if row:
        set_cols = [k for k in data.keys() if k not in key_cols and k not in ("created_at",)]
        if set_cols:
            cur.execute(
                f"UPDATE {table} SET {', '.join([f'{k}=?' for k in set_cols])} WHERE {where}",
                [data[k] for k in set_cols] + params,
            )
        return "updated"
    colnames = list(data.keys())
    values = [data[k] for k in colnames]
    try:
        cur.execute(
            f"INSERT INTO {table} ({', '.join(colnames)}) VALUES ({', '.join(['?'] * len(colnames))})",
            values,
        )
        return "inserted"
    except Exception:
        cur.execute(f"SELECT rowid FROM {table} WHERE {where}", params)
        if cur.fetchone():
            set_cols = [k for k in data.keys() if k not in key_cols and k not in ("created_at",)]
            if set_cols:
                cur.execute(
                    f"UPDATE {table} SET {', '.join([f'{k}=?' for k in set_cols])} WHERE {where}",
                    [data[k] for k in set_cols] + params,
                )
            return "existing"
        raise'''
if old not in s:
    raise SystemExit('upsert block not found')
s = s.replace(old, new)

# column name mapping fixes
s = s.replace(
'''    for r in brands:
        name = (r.get("brand_name") or "").strip()''',
'''    for r in brands:
        name = (r.get("brand_name") or r.get("brand_or_manufacturer") or r.get("name") or "").strip()''')
s = s.replace(
'''        status = (r.get("verification_status") or "Needs Verification").strip() or "Needs Verification"''',
'''        status = (r.get("verification_status") or r.get("evidence_status") or "Needs Verification").strip() or "Needs Verification"''',
1)
s = s.replace(
'''    for r in products:
        pname = (r.get("product_name") or "").strip()
        if not pname:
            continue
        mat_name = r.get("material_name") or r.get("canonical_material_name") or ""''',
'''    for r in products:
        pname = (r.get("product_name") or r.get("product_or_model") or r.get("name") or "").strip()
        if not pname:
            continue
        mat_name = r.get("material_name") or r.get("canonical_material_name") or r.get("material_family") or ""''')
s = s.replace(
'''        bname = (r.get("brand_name") or "").strip()''',
'''        bname = (r.get("brand_name") or r.get("brand_or_manufacturer") or r.get("manufacturer") or "").strip()''',
1)
s = s.replace(
'''    for r in evidence:
        pname = (r.get("product_name") or "").strip()
        bname = (r.get("brand_name") or "").strip()
        mat_name = (r.get("material_name") or "").strip()''',
'''    for r in evidence:
        pname = (r.get("product_name") or r.get("product_or_model") or "").strip()
        bname = (r.get("brand_name") or r.get("brand_or_manufacturer") or "").strip()
        mat_name = (r.get("material_name") or r.get("material_family") or "").strip()''')
# remaining status replacements
s = s.replace(
'''        status = (r.get("verification_status") or "Needs Verification").strip() or "Needs Verification"''',
'''        status = (r.get("verification_status") or r.get("evidence_status") or "Needs Verification").strip() or "Needs Verification"''')
s = s.replace(
'''        note = (r.get("evidence_note") or r.get("notes") or "").strip() or None''',
'''        note = (r.get("evidence_note") or r.get("notes") or r.get("variant_or_spec_evidence") or "").strip() or None''')
s = s.replace(
'''"source_title": (r.get("source_title") or None), "source_url": url,''',
'''"source_title": (r.get("source_title") or r.get("material_family") or None), "source_url": url,''')
s = s.replace(
'''        if not (pid or bid) or not (url or note or r.get("source_title")):
            report["counts"]["evidence_skipped_incomplete"] += 1
            continue''',
'''        if not (pid or bid) or not (url or note or r.get("source_title") or r.get("material_family")):
            report["counts"]["evidence_skipped_incomplete"] += 1
            continue''')

p.write_text(s, encoding='utf-8')
print('ok')
