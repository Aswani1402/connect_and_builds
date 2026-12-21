import json, os, shutil, sqlite3, sys
from pathlib import Path

ROOT = Path(r"C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds_catalogue_implementation")
SRC = Path(r"C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds\nanjilbuilds.db")
TMP = ROOT / "catalogue_implementation" / "_tmp"
TMP.mkdir(exist_ok=True)
DST = TMP / "legacy_migrated.db"
if DST.exists():
    DST.unlink()
shutil.copy2(SRC, DST)

con = sqlite3.connect(DST)
cur = con.cursor()
cur.execute("PRAGMA foreign_keys=OFF")

def has_table(name):
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (name,))
    return cur.fetchone() is not None

def cols(table):
    cur.execute(f"PRAGMA table_info({table})")
    return {r[1] for r in cur.fetchall()}

def add_col(table, ddl):
    name = ddl.split()[0]
    if name not in cols(table):
        cur.execute(f"ALTER TABLE {table} ADD COLUMN {ddl}")
        return True
    return False

# New tables (additive). Use simple SQL compatible with SQLite.
stmts = [
    """CREATE TABLE IF NOT EXISTS material_aliases (
        id VARCHAR(32) PRIMARY KEY,
        material_id VARCHAR(32) NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        alias_name VARCHAR(255) NOT NULL,
        locale VARCHAR(16) NOT NULL DEFAULT 'en',
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        CONSTRAINT ix_material_aliases_mat_alias UNIQUE (material_id, alias_name))""",
    "CREATE INDEX IF NOT EXISTS ix_material_aliases_material_id ON material_aliases(material_id)",
    "CREATE INDEX IF NOT EXISTS ix_material_aliases_alias_name ON material_aliases(alias_name)",
    """CREATE TABLE IF NOT EXISTS catalogue_manufacturers (
        id VARCHAR(32) PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, normalized_name VARCHAR(255) NOT NULL,
        website_url VARCHAR(500), country VARCHAR(100) NOT NULL DEFAULT 'India', state VARCHAR(100),
        is_active BOOLEAN NOT NULL DEFAULT 1, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL)""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_manufacturers_normalized_name ON catalogue_manufacturers(normalized_name)",
    """CREATE TABLE IF NOT EXISTS catalogue_brands (
        id VARCHAR(32) PRIMARY KEY, manufacturer_id VARCHAR(32) REFERENCES catalogue_manufacturers(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL, normalized_name VARCHAR(255) NOT NULL, slug VARCHAR(255) NOT NULL,
        origin_country VARCHAR(100), website_url VARCHAR(500), verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification',
        is_active BOOLEAN NOT NULL DEFAULT 1, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_brand_name_mfr UNIQUE (normalized_name, manufacturer_id))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brands_manufacturer_id ON catalogue_brands(manufacturer_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brands_name ON catalogue_brands(name)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brands_normalized_name ON catalogue_brands(normalized_name)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brands_slug ON catalogue_brands(slug)",
    """CREATE TABLE IF NOT EXISTS catalogue_brand_aliases (
        id VARCHAR(32) PRIMARY KEY, brand_id VARCHAR(32) NOT NULL REFERENCES catalogue_brands(id) ON DELETE CASCADE,
        alias_name VARCHAR(255) NOT NULL, normalized_alias VARCHAR(255) NOT NULL, locale VARCHAR(32) NOT NULL DEFAULT 'en',
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_brand_alias_unique UNIQUE (brand_id, normalized_alias))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brand_aliases_brand_id ON catalogue_brand_aliases(brand_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_brand_aliases_alias_name ON catalogue_brand_aliases(alias_name)",
    """CREATE TABLE IF NOT EXISTS catalogue_products (
        id VARCHAR(32) PRIMARY KEY, material_id VARCHAR(32) NOT NULL REFERENCES materials(id) ON DELETE RESTRICT,
        brand_id VARCHAR(32) REFERENCES catalogue_brands(id) ON DELETE SET NULL,
        manufacturer_id VARCHAR(32) REFERENCES catalogue_manufacturers(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL, normalized_name VARCHAR(255) NOT NULL, model_name VARCHAR(255),
        product_type VARCHAR(100), description TEXT, official_url VARCHAR(500),
        verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification', is_orderable BOOLEAN NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT 1, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_product_material_brand_name UNIQUE (material_id, brand_id, normalized_name))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_products_material_id ON catalogue_products(material_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_products_brand_id ON catalogue_products(brand_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_products_name ON catalogue_products(name)",
    """CREATE TABLE IF NOT EXISTS catalogue_product_aliases (
        id VARCHAR(32) PRIMARY KEY, product_id VARCHAR(32) NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
        alias_name VARCHAR(255) NOT NULL, normalized_alias VARCHAR(255) NOT NULL, locale VARCHAR(32) NOT NULL DEFAULT 'en',
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_product_alias_unique UNIQUE (product_id, normalized_alias))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_product_aliases_product_id ON catalogue_product_aliases(product_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_product_evidence (
        id VARCHAR(32) PRIMARY KEY, product_id VARCHAR(32) REFERENCES catalogue_products(id) ON DELETE CASCADE,
        brand_id VARCHAR(32) REFERENCES catalogue_brands(id) ON DELETE SET NULL,
        variant_id VARCHAR(32), orderable_variant_id VARCHAR(32),
        source_type VARCHAR(100) NOT NULL, source_title VARCHAR(500), source_url VARCHAR(1000), evidence_note TEXT,
        verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification', verified_by VARCHAR(100), verified_at DATETIME,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL)""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_product_evidence_product_id ON catalogue_product_evidence(product_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_product_specs (
        id VARCHAR(32) PRIMARY KEY, product_id VARCHAR(32) NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
        spec_key VARCHAR(100) NOT NULL, spec_value VARCHAR(255) NOT NULL, unit VARCHAR(50), value_type VARCHAR(50) NOT NULL DEFAULT 'string',
        verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification',
        evidence_id VARCHAR(32) REFERENCES catalogue_product_evidence(id) ON DELETE SET NULL,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_product_spec_unique UNIQUE (product_id, spec_key, spec_value))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_product_specs_product_id ON catalogue_product_specs(product_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_product_variants (
        id VARCHAR(32) PRIMARY KEY, product_id VARCHAR(32) NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
        variant_name VARCHAR(255) NOT NULL, normalized_variant_name VARCHAR(255) NOT NULL,
        grade VARCHAR(100), size_label VARCHAR(100), thickness VARCHAR(100), finish VARCHAR(100), color VARCHAR(100),
        pack_size VARCHAR(100), unit VARCHAR(50), attributes_json TEXT,
        verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification', is_active BOOLEAN NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_product_variant_unique UNIQUE (product_id, normalized_variant_name))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_product_variants_product_id ON catalogue_product_variants(product_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_orderable_variants (
        id VARCHAR(32) PRIMARY KEY, variant_id VARCHAR(32) NOT NULL REFERENCES catalogue_product_variants(id) ON DELETE CASCADE,
        product_id VARCHAR(32) NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
        material_id VARCHAR(32) NOT NULL REFERENCES materials(id) ON DELETE RESTRICT,
        sku_code VARCHAR(120), display_label VARCHAR(500) NOT NULL, normalized_label VARCHAR(500) NOT NULL,
        unit VARCHAR(50) NOT NULL DEFAULT 'Unit', pack_quantity VARCHAR(100), min_order_qty INTEGER, mrp_paise BIGINT, lead_time_days INTEGER,
        is_orderable BOOLEAN NOT NULL DEFAULT 0, verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification',
        is_active BOOLEAN NOT NULL DEFAULT 1, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_orderable_variant_unique UNIQUE (variant_id, normalized_label))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_orderable_variants_variant_id ON catalogue_orderable_variants(variant_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_orderable_variants_product_id ON catalogue_orderable_variants(product_id)",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_orderable_variants_material_id ON catalogue_orderable_variants(material_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_material_product_links (
        id VARCHAR(32) PRIMARY KEY, material_id VARCHAR(32) NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
        product_id VARCHAR(32) NOT NULL REFERENCES catalogue_products(id) ON DELETE CASCADE,
        relation_type VARCHAR(50) NOT NULL DEFAULT 'primary', verification_status VARCHAR(50) NOT NULL DEFAULT 'Needs Verification',
        created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_material_product_link_unique UNIQUE (material_id, product_id, relation_type))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_material_product_links_material_id ON catalogue_material_product_links(material_id)",
    """CREATE TABLE IF NOT EXISTS catalogue_source_mappings (
        id VARCHAR(32) PRIMARY KEY, source_system VARCHAR(100) NOT NULL, source_record_type VARCHAR(100) NOT NULL,
        source_record_key VARCHAR(255) NOT NULL, canonical_entity_type VARCHAR(100) NOT NULL, canonical_entity_id VARCHAR(32) NOT NULL,
        mapping_status VARCHAR(50) NOT NULL DEFAULT 'mapped', notes TEXT, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
        CONSTRAINT ix_source_mapping_unique UNIQUE (source_system, source_record_type, source_record_key, canonical_entity_type, canonical_entity_id))""",
    "CREATE INDEX IF NOT EXISTS ix_catalogue_source_mappings_canonical_entity_id ON catalogue_source_mappings(canonical_entity_id)",
]
for s in stmts:
    cur.execute(s)

# additive columns on procurement tables
changes = []
for table, newcols in {
    'requirement_line_items': [
        "brand_id VARCHAR(32)",
        "product_id VARCHAR(32)",
        "product_variant_id VARCHAR(32)",
        "orderable_variant_id VARCHAR(32)",
        "selected_product_label VARCHAR(500)",
        "selected_variant_label VARCHAR(500)",
    ],
    'quote_line_items': [
        "material_id VARCHAR(32)",
        "product_id VARCHAR(32)",
        "product_variant_id VARCHAR(32)",
        "orderable_variant_id VARCHAR(32)",
        "selected_product_label VARCHAR(500)",
        "selected_variant_label VARCHAR(500)",
    ],
    'purchase_order_items': [
        "material_id VARCHAR(32)",
        "product_id VARCHAR(32)",
        "product_variant_id VARCHAR(32)",
        "orderable_variant_id VARCHAR(32)",
        "selected_product_label VARCHAR(500)",
        "selected_variant_label VARCHAR(500)",
    ],
}.items():
    if not has_table(table):
        continue
    for ddl in newcols:
        if add_col(table, ddl):
            changes.append(f"{table}.{ddl.split()[0]}")

# indexes for new columns
for table in ['requirement_line_items','quote_line_items','purchase_order_items']:
    if not has_table(table): continue
    for col in ['material_id','brand_id','product_id','product_variant_id','orderable_variant_id']:
        if col in cols(table):
            cur.execute(f"CREATE INDEX IF NOT EXISTS ix_{table}_{col} ON {table}({col})")

# alembic version: only stamp if table exists and version is 0023
if has_table('alembic_version'):
    cur.execute("SELECT version_num FROM alembic_version")
    rows = cur.fetchall()
    if rows == [('0023_api_key_encrypted',)]:
        cur.execute("UPDATE alembic_version SET version_num='0024_catalogue_hierarchy'")
        changes.append('alembic_version stamped 0024_catalogue_hierarchy')
    else:
        changes.append(f'alembic_version left as-is: {rows}')

con.commit()

# verify
tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
rli = cols('requirement_line_items') if has_table('requirement_line_items') else []
qli = cols('quote_line_items') if has_table('quote_line_items') else []
poi = cols('purchase_order_items') if has_table('purchase_order_items') else []
mat_count = cur.execute("SELECT COUNT(*) FROM materials").fetchone()[0]
req_count = cur.execute("SELECT COUNT(*) FROM requirement_line_items").fetchone()[0]
con.close()

result = {
    'disposable_db': str(DST),
    'new_tables_present': {t: (t in tables) for t in [
        'catalogue_manufacturers','catalogue_brands','catalogue_brand_aliases','catalogue_products','catalogue_product_aliases',
        'catalogue_product_specs','catalogue_product_variants','catalogue_orderable_variants','catalogue_product_evidence',
        'catalogue_material_product_links','catalogue_source_mappings']},
    'procurement_columns_present': {
        'requirement_line_items.product_id': 'product_id' in rli,
        'requirement_line_items.orderable_variant_id': 'orderable_variant_id' in rli,
        'quote_line_items.product_id': 'product_id' in qli,
        'purchase_order_items.product_id': 'product_id' in poi,
    },
    'materials_count_preserved': mat_count,
    'requirement_line_items_count_preserved': req_count,
    'changes': changes,
}
print(json.dumps(result, indent=2))
