import csv
import json
import os
import re
import hashlib
from collections import Counter, defaultdict
from datetime import datetime

BASE = os.path.dirname(__file__)
SCRATCH = r"C:\Users\ASWINI~1\AppData\Local\Temp\commandcode\C--Users-Aswini-Ayappan-OneDrive-Desktop-najil-builds\fbf79432-3f6a-47c4-b911-c0ece97c2e59\scratchpad\cat"
OUT = BASE

SHEETS = {
    'readme': 'Read_Me.csv',
    'master': 'Master_Reconciliation.csv',
    'expanded': 'Expanded_Catalogue.csv',
    'csvonly': 'CSV-only_Review.csv',
    'cat_audit': 'Category_Subcategory_Audit.csv',
    'repeated': 'Repeated_Name_Review.csv',
    'brand_family': 'Brand_Family_Map.csv',
    'variant_templates': 'Variant_Attribute_Templates.csv',
    'external_evidence': 'External_Evidence.csv',
    'athangudi': 'Athangudi_Classification.csv',
    'search_qa': 'Search_QA_Requirements.csv',
    'db_rules': 'Database___Import_Rules.csv',
    'product_evidence': 'Product_Evidence.csv',
}


def read_csv(name):
    path = os.path.join(SCRATCH, name)
    with open(path, newline='', encoding='utf-8') as f:
        return list(csv.DictReader(f))


def norm(s):
    s = str(s or '').strip().lower()
    s = s.replace('&', ' and ')
    s = re.sub(r"[^a-z0-9\s/\-\.()]+", ' ', s)
    s = re.sub(r'\s+', ' ', s).strip()
    return s


def norm_key(cat, sub, mat):
    return (norm(cat), norm(sub), norm(mat))


def sha1(s):
    return hashlib.sha1(s.encode('utf-8')).hexdigest()[:16]


def write_csv(path, fieldnames, rows):
    with open(path, 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, extrasaction='ignore')
        w.writeheader()
        for r in rows:
            w.writerow(r)


master = read_csv(SHEETS['master'])
expanded = read_csv(SHEETS['expanded'])
csvonly = read_csv(SHEETS['csvonly'])
cat_audit = read_csv(SHEETS['cat_audit'])
repeated = read_csv(SHEETS['repeated'])
brand_family = read_csv(SHEETS['brand_family'])
variant_templates = read_csv(SHEETS['variant_templates'])
external_evidence = read_csv(SHEETS['external_evidence'])
athangudi = read_csv(SHEETS['athangudi'])
search_qa = read_csv(SHEETS['search_qa'])
db_rules = read_csv(SHEETS['db_rules'])
product_evidence = read_csv(SHEETS['product_evidence'])

# --- reconciliation ---
source_rows = []
presence_counter = Counter()
expanded_keys = set()
csv_keys = set()
all_exact = set()
normalized_to_exact = defaultdict(set)
rows_by_nkey = defaultdict(list)

for i, r in enumerate(master, start=2):
    cat = (r.get('Category') or '').strip()
    sub = (r.get('Subcategory') or '').strip()
    mat = (r.get('Material') or '').strip()
    presence = (r.get('Exact source presence') or '').strip()
    exp_row = (r.get('Expanded source row') or '').strip()
    csv_row = (r.get('Original CSV row') or '').strip()
    norm_note = (r.get('Case/whitespace-normalized match note') or '').strip()
    ident_note = (r.get('Identity note') or '').strip()
    exact = (cat, sub, mat)
    nkey = norm_key(cat, sub, mat)
    all_exact.add(exact)
    normalized_to_exact[nkey].add(exact)
    presence_counter[presence] += 1
    if 'Expanded' in presence:
        expanded_keys.add(exact)
    if presence.startswith('Original CSV'):
        csv_keys.add(exact)
    # classification
    if presence == 'Both sources (exact)':
        dup_class = 'exact_duplicate_across_sources'
        review = 'keep_canonical_single_record'
    elif presence == 'Expanded source only':
        dup_class = 'expanded_only'
        review = 'keep_review_context'
    elif presence == 'Original CSV only (exact)':
        dup_class = 'csv_only_exact'
        review = 'preserve_review_no_silent_merge'
    else:
        dup_class = 'unknown'
        review = 'manual_review'
    row = {
        'source_sheet': 'Master Reconciliation',
        'source_row_number': i,
        'category': cat,
        'subcategory': sub,
        'material_name': mat,
        'exact_source_presence': presence,
        'expanded_source_row': exp_row,
        'original_csv_row': csv_row,
        'normalized_match_note': norm_note,
        'identity_note': ident_note,
        'normalized_key': '||'.join(nkey),
        'duplicate_or_alias_classification': dup_class,
        'review_status': review,
        'decision_reason': 'Preserve source record; canonical mapping assigned by normalized key with same category/subcategory context.',
    }
    source_rows.append(row)
    rows_by_nkey[nkey].append(row)

print(f"loaded master rows={len(source_rows)} distinct_exact={len(all_exact)} norm_groups={len(normalized_to_exact)}")

# verify workbook-stated counts
workbook_counts = {
    'master_rows_total': len(master),
    'expanded_rows_total': len(expanded),
    'csv_only_rows_total': len(csvonly),
    'master_distinct_exact_triplets': len(all_exact),
    'master_expanded_present_triplets': len(expanded_keys),
    'master_csv_present_triplets': len(csv_keys),
    'presence_counts': dict(presence_counter),
    'normalized_key_groups': len(normalized_to_exact),
    'normalized_groups_with_multiple_exact_variants': sum(1 for v in normalized_to_exact.values() if len(v) > 1),
}

# CSV-only normalized counterpart verification (precompute expanded norm set once)
expanded_norm = {norm_key(*k) for k in expanded_keys}
csvonly_rows = []
csvonly_norm_counterpart = 0
for i, r in enumerate(csvonly, start=2):
    cat = (r.get('Category') or '').strip()
    sub = (r.get('Subcategory') or '').strip()
    mat = (r.get('Material') or '').strip()
    csv_row = (r.get('CSV row') or '').strip()
    present = (r.get('Present in Expanded (case/whitespace normalized)?') or '').strip()
    norm_note = (r.get('Normalized counterpart (example)') or '').strip()
    review_note = (r.get('Review note') or '').strip()
    nkey = norm_key(cat, sub, mat)
    has_norm_counterpart = nkey in expanded_norm
    if has_norm_counterpart:
        csvonly_norm_counterpart += 1
    csvonly_rows.append({
        'source_sheet': 'CSV-only Review',
        'source_row_number': i,
        'category': cat,
        'subcategory': sub,
        'material_name': mat,
        'csv_row': csv_row,
        'workbook_present_in_expanded_normalized': present,
        'workbook_normalized_counterpart_example': norm_note,
        'workbook_review_note': review_note,
        'computed_has_normalized_counterpart_in_expanded': 'YES' if has_norm_counterpart else 'NO',
        'normalized_key': '||'.join(nkey),
        'review_status': 'preserve_review_no_silent_merge',
        'decision_reason': 'CSV-only exact record has normalized counterpart in expanded source per workbook and recomputation; keep as source evidence and map to same canonical candidate only within identical category/subcategory context after review.',
    })
workbook_counts['csvonly_rows_recomputed'] = len(csvonly_rows)
workbook_counts['csvonly_rows_with_normalized_counterpart_in_expanded_recomputed'] = csvonly_norm_counterpart
print(f"csvonly rows={len(csvonly_rows)} norm_counterpart={csvonly_norm_counterpart}")

# canonical materials: one per normalized key but PRESERVE category/subcategory context.
# same normalized material name in different category/subcategory is NOT merged.
canonical = {}
canonical_rows = []
for r in source_rows:
    cat, sub, mat = r['category'], r['subcategory'], r['material_name']
    ck = norm_key(cat, sub, mat)
    cid = 'cmat_' + sha1('||'.join(ck))
    if cid not in canonical:
        canonical[cid] = {
            'canonical_material_id': cid,
            'category': cat,
            'subcategory': sub,
            'canonical_material_name': mat.strip(),
            'normalized_key': '||'.join(ck),
            'source_presence': r['exact_source_presence'],
            'expanded_source_rows': set(),
            'csv_source_rows': set(),
            'source_record_count': 0,
            'has_expanded_source': False,
            'has_csv_source': False,
            'review_status': 'active_canonical_candidate',
            'needs_verification': 'NO',
            'notes': '',
        }
    c = canonical[cid]
    c['source_record_count'] += 1
    if r['expanded_source_row']:
        c['expanded_source_rows'].add(r['expanded_source_row'])
        c['has_expanded_source'] = True
    if r['original_csv_row']:
        c['csv_source_rows'].add(r['original_csv_row'])
        c['has_csv_source'] = True
    # prefer expanded naming when both
    if r['exact_source_presence'] == 'Both sources (exact)' or (c['source_presence'] != 'Both sources (exact)' and r['exact_source_presence'] == 'Expanded source only'):
        c['canonical_material_name'] = mat.strip()
        c['source_presence'] = r['exact_source_presence'] if r['exact_source_presence'] == 'Both sources (exact)' else c['source_presence']

for cid, c in sorted(canonical.items(), key=lambda kv: (kv[1]['category'].lower(), kv[1]['subcategory'].lower(), kv[1]['canonical_material_name'].lower())):
    canonical_rows.append({
        'canonical_material_id': cid,
        'category': c['category'],
        'subcategory': c['subcategory'],
        'canonical_material_name': c['canonical_material_name'],
        'normalized_key': c['normalized_key'],
        'source_presence': c['source_presence'],
        'source_record_count': c['source_record_count'],
        'has_expanded_source': 'YES' if c['has_expanded_source'] else 'NO',
        'has_csv_source': 'YES' if c['has_csv_source'] else 'NO',
        'expanded_source_rows': ';'.join(sorted(c['expanded_source_rows'], key=lambda x: int(x) if x.isdigit() else x)),
        'original_csv_rows': ';'.join(sorted(c['csv_source_rows'], key=lambda x: int(x) if x.isdigit() else x)),
        'review_status': c['review_status'],
        'needs_verification': c['needs_verification'],
        'notes': 'Same normalized name in different category/subcategory is preserved as separate canonical record.',
    })

# source to canonical mapping
source_to_canonical = []
for r in source_rows:
    cid = 'cmat_' + sha1('||'.join(norm_key(r['category'], r['subcategory'], r['material_name'])))
    source_to_canonical.append({
        'source_sheet': r['source_sheet'],
        'source_row_number': r['source_row_number'],
        'category': r['category'],
        'subcategory': r['subcategory'],
        'material_name': r['material_name'],
        'normalized_key': r['normalized_key'],
        'canonical_material_id': cid,
        'mapping_type': 'normalized_context_match',
        'mapping_confidence': 'high' if r['exact_source_presence'] == 'Both sources (exact)' else 'medium',
        'review_status': r['review_status'],
        'decision_reason': r['decision_reason'],
    })

# duplicate review: normalized groups where multiple exact variants exist within same cat/sub
duplicate_rows = []
for nkey, exacts in sorted(normalized_to_exact.items()):
    if len(exacts) > 1:
        for ex in sorted(exacts):
            duplicate_rows.append({
                'normalized_key': '||'.join(nkey),
                'category': ex[0],
                'subcategory': ex[1],
                'material_name': ex[2],
                'duplicate_group_size': len(exacts),
                'classification': 'case_whitespace_or_punctuation_variant',
                'recommended_action': 'map_to_same_canonical_material_within_same_context',
                'review_status': 'review_recommended',
                'reason': 'Multiple exact strings share same normalized key in same category/subcategory context.',
            })

# also flag same normalized material name across different category/subcategory (not duplicates)
cross_context = defaultdict(set)
for r in source_rows:
    nk = norm(r['material_name'])
    cross_context[nk].add((r['category'], r['subcategory'], r['material_name']))
for nk, ctxs in sorted(cross_context.items()):
    if len(ctxs) > 1:
        for cat, sub, mat in sorted(ctxs):
            duplicate_rows.append({
                'normalized_key': nk,
                'category': cat,
                'subcategory': sub,
                'material_name': mat,
                'duplicate_group_size': len(ctxs),
                'classification': 'same_name_different_context',
                'recommended_action': 'do_not_merge_without_domain_review',
                'review_status': 'manual_review',
                'reason': 'Same normalized material name appears in multiple category/subcategory contexts; may be valid contextual reuse or classification issue.',
            })
print(f"duplicate rows so far={len(duplicate_rows)}")

# aliases from normalized variants (same context) - use indexed lookup
alias_rows = []
seen_alias = set()
for nkey, exacts in normalized_to_exact.items():
    if len(exacts) <= 1:
        continue
    candidates = rows_by_nkey.get(nkey, [])
    preferred = None
    for r in candidates:
        if r['exact_source_presence'] == 'Both sources (exact)':
            preferred = r['material_name']
            break
    if not preferred:
        for r in candidates:
            if r['exact_source_presence'] == 'Expanded source only':
                preferred = r['material_name']
                break
    if not preferred and candidates:
        preferred = candidates[0]['material_name']
    if not preferred:
        continue
    cid = 'cmat_' + sha1('||'.join(nkey))
    for ex in sorted(exacts):
        alias_name = ex[2]
        if alias_name == preferred:
            continue
        k = (cid, alias_name.lower())
        if k in seen_alias:
            continue
        seen_alias.add(k)
        alias_rows.append({
            'canonical_material_id': cid,
            'category': ex[0],
            'subcategory': ex[1],
            'canonical_material_name': preferred,
            'alias_name': alias_name,
            'alias_type': 'case_whitespace_punctuation_variant',
            'locale': 'en',
            'review_status': 'review_recommended',
            'reason': 'Normalized variant of same material name in same category/subcategory context.',
        })
print(f"alias rows={len(alias_rows)}")

# category/subcategory audit
category_rows = []
for i, r in enumerate(cat_audit, start=2):
    category_rows.append({
        'source_sheet': 'Category Subcategory Audit',
        'source_row_number': i,
        'category': (r.get('Category') or '').strip(),
        'subcategory': (r.get('Subcategory') or '').strip(),
        'expanded_source_records': (r.get('Expanded source records') or '').strip(),
        'distinct_material_strings': (r.get('Distinct material strings') or '').strip(),
        'repeated_strings_within_pair': (r.get('Repeated strings within pair') or '').strip(),
        'audit_note': (r.get('Audit note') or '').strip(),
        'review_status': 'preserve_review',
    })

# unresolved records = csv-only rows + repeated-name different-context rows + any unknown presence
unresolved_rows = []
for r in csvonly_rows:
    unresolved_rows.append({
        'source_sheet': r['source_sheet'],
        'source_row_number': r['source_row_number'],
        'category': r['category'],
        'subcategory': r['subcategory'],
        'material_name': r['material_name'],
        'issue_type': 'csv_only_needs_context_review',
        'review_status': 'manual_review',
        'details': r['workbook_review_note'],
        'computed_evidence': f"normalized_counterpart_in_expanded={r['computed_has_normalized_counterpart_in_expanded']}",
    })
# repeated name review rows from workbook
for i, r in enumerate(repeated, start=2):
    unresolved_rows.append({
        'source_sheet': 'Repeated Name Review',
        'source_row_number': i,
        'category': '',
        'subcategory': '',
        'material_name': (r.get('Normalized material name') or '').strip(),
        'issue_type': 'same_name_multiple_contexts',
        'review_status': 'manual_review',
        'details': (r.get('Review note') or '').strip(),
        'computed_evidence': (r.get('Placements') or '').strip(),
    })

# write outputs
write_csv(os.path.join(OUT, 'catalogue_source_reconciliation.csv'),
          ['source_sheet','source_row_number','category','subcategory','material_name','exact_source_presence','expanded_source_row','original_csv_row','normalized_match_note','identity_note','normalized_key','duplicate_or_alias_classification','review_status','decision_reason'],
          source_rows)
write_csv(os.path.join(OUT, 'catalogue_canonical_materials.csv'),
          ['canonical_material_id','category','subcategory','canonical_material_name','normalized_key','source_presence','source_record_count','has_expanded_source','has_csv_source','expanded_source_rows','original_csv_rows','review_status','needs_verification','notes'],
          canonical_rows)
write_csv(os.path.join(OUT, 'catalogue_duplicate_review.csv'),
          ['normalized_key','category','subcategory','material_name','duplicate_group_size','classification','recommended_action','review_status','reason'],
          duplicate_rows)
write_csv(os.path.join(OUT, 'catalogue_aliases.csv'),
          ['canonical_material_id','category','subcategory','canonical_material_name','alias_name','alias_type','locale','review_status','reason'],
          alias_rows)
write_csv(os.path.join(OUT, 'catalogue_category_subcategory_audit.csv'),
          ['source_sheet','source_row_number','category','subcategory','expanded_source_records','distinct_material_strings','repeated_strings_within_pair','audit_note','review_status'],
          category_rows)
write_csv(os.path.join(OUT, 'catalogue_unresolved_records.csv'),
          ['source_sheet','source_row_number','category','subcategory','material_name','issue_type','review_status','details','computed_evidence'],
          unresolved_rows)
write_csv(os.path.join(OUT, 'catalogue_source_to_canonical_mapping.csv'),
          ['source_sheet','source_row_number','category','subcategory','material_name','normalized_key','canonical_material_id','mapping_type','mapping_confidence','review_status','decision_reason'],
          source_to_canonical)

summary = {
    'generated_at': datetime.now().isoformat(),
    'workbook_counts': workbook_counts,
    'outputs': {
        'source_reconciliation_rows': len(source_rows),
        'canonical_material_rows': len(canonical_rows),
        'duplicate_review_rows': len(duplicate_rows),
        'alias_rows': len(alias_rows),
        'category_subcategory_audit_rows': len(category_rows),
        'unresolved_rows': len(unresolved_rows),
        'source_to_canonical_rows': len(source_to_canonical),
        'csvonly_rows': len(csvonly_rows),
    },
    'notes': [
        'Counts are computed from workbook sheets exported without sampling.',
        'Source rows are not treated as orderable SKUs.',
        'Canonical materials are keyed by normalized category+subcategory+material name to preserve context.',
        'Same normalized name in different category/subcategory is preserved and flagged for manual review, not merged.',
        'CSV-only rows with normalized counterparts are preserved for review and not silently merged.',
    ]
}
with open(os.path.join(OUT, 'reconciliation_summary.json'), 'w', encoding='utf-8') as f:
    json.dump(summary, f, indent=2)

print(json.dumps(summary['workbook_counts'], indent=2))
print('outputs', summary['outputs'])
