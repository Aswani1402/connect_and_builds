# C1 · Catalogue reconciliation

**21 December 2026 · Read-only review · Awaiting acceptance**

The 6,319 local materials reconcile completely to the original CSV side of the workbook. **864 additional placements** use names already present in the same category under a different subcategory. **206 proposed groups** have no same-name match. Treat both sets as review queues. No row was added, merged, changed, approved or published.

## Review files

| File | What to filter |
| --- | --- |
| [Source paths](source-paths.csv) · 10,633 rows | Filter `original_expanded_row` to nonblank for the 7,183 placements. Filter `db_path_status` to `name_only_other_path` for 864 unmatched paths. Only `matched_db_id` is a path match. |
| [Staging groups](staging-groups.csv) · 6,135 rows | Filter `review_group` to `new_candidate` for the 206 candidates. Use `placements > 1` for repeated groups, `unmatched_placements > 0` for placement conflicts, and `identity_evidence` for verification needs. |
| [Database materials](database-materials.csv) · 6,319 rows | One row per existing ID with code, parents, group, aliases, unit differences, vendor mapping count and legacy line references. Filter `normalized_name_db_count > 1`, `unit_differs = True`, or `legacy_requirement_line_count > 0`. |
| [Evidence review](evidence-review.csv) · 272 rows | Staging IDs and parent links for all 180 brands, 50 product lines and 42 options. Filter by `kind`, `workbook_scope` and evidence key. These are workbook entries only. |

Use the source worksheet row columns to trace records. An original CSV row and its case-adjusted expanded counterpart can point to the same placement sheet row. A blank original source row means the exact string was absent from that source. List fields use a vertical bar separator. These files are audit outputs, unsuitable for direct import.

## Scope and sources

- Branch `rebrand/connect-and-builds`, HEAD `cb977b2b986d29f98a82ead3973cbea071a434cc`. The working tree already contained catalogue search changes. C1 leaves those changes and concurrent work intact.
- [Supplied workbook](../../catalogue_implementation/Connect_and_Builds_Improved_Master_Catalogue.xlsx). The available copy lacks the “(1)” suffix. The project and Downloads copies match byte for byte. SHA-256 `D163C157D6D8BCE250C69CFD2DE9242A6396FB69FB0303D7969BD62559CEF40C`. A separately revised “(1)” file was unavailable.
- All 22 worksheets were read. START.HERE and Import Rules keep staging identifiers, original placements, evidence levels and commercial offers separate. Overview totals were checked against the detail sheets. The Search QA sheet contains 44 unexecuted criteria reserved for later tasks.
- Primary comparison against loopback PostgreSQL 16.14, `nanjilbuilds_test`, 78 public tables, Alembic `0041_procurement_catalogue_merge`. The connection enforced a read-only repeatable-read transaction and ended with rollback. No production or Neon connection.
- Independent checks against root `nanjilbuilds.db` opened read-only at `0005_add_active_rfq_claims` and [the public snapshot](../../apps/web/src/data/catalogue.json). The separate `apps/nanjilbuilds.db` contains zero materials. Its counts were excluded. Local snapshots cannot establish production inventory or procurement history.

## Database structure and counts

| Area | Local PostgreSQL observation |
| --- | --- |
| Taxonomy | 10 `material_categories`, 184 `material_subcategories`. All 6,319 material category IDs agree with their subcategory parents. |
| Materials | 6,319 active records. All IDs and codes are unique, from `mat_000001` through `mat_006319` with corresponding `MAT-` codes. Nine units. No populated `spec` or `grade_variant`. |
| Names and aliases | 5,932 distinct material names after case and whitespace normalization. 290 `material_aliases` rows represent 17 alias strings on 100 materials. Ten alias strings point to multiple IDs. |
| Product hierarchy | Zero manufacturers, brands, products, product specifications, product variants, orderable variants, product evidence, brand/product aliases, material–product links and source mappings. No IDs in these tables to carry across. |
| Related records | 331 vendor rows in the test database, 1,452 vendor-material mappings across 330 materials, two active pending-review product listings without material IDs and 47 services. The legacy snapshot has 272 vendors. These are distinct data sets. |
| Workflow | All catalogue submission, review, category proposal and publication tables are empty in this test database. |

The [material models](../../packages/db/models/catalogue.py) link material to both parents. In the [hierarchy models](../../packages/db/models/catalogue_hierarchy.py), a product references a material and optional brand or manufacturer. A variant references a product. The orderable row carries material, product, variant and optional SKU. Vendor mappings and offers have separate identities. The public snapshot agrees on all material IDs, names and parent IDs. **1,779 units differ** between PostgreSQL and the snapshot. Neither source alone verifies which unit is commercially correct.

## How the counts reconcile

Compare the ordered triple of category, subcategory and material name first as stored, then by Unicode case folding, trimming and collapsing whitespace. Preserve punctuation, word order and every source row. A name alone never assigns a database ID. Match staging groups through their original placements, rather than relying on the proposed display name.

| Exact source membership | Rows | Database outcome |
| --- | ---: | --- |
| Both sources | 2,869 | Exact path matches |
| Original CSV only | 3,450 | Exact DB paths with corresponding case or spacing differences in the expanded sheet |
| Expanded only, existing path | 3,450 | Match those same 3,450 DB paths after normalization |
| Expanded only, other path | 864 | Existing name and category, different subcategory. No ID assigned to the new path. |
| **Exact union** | **10,633** | **6,319 distinct matched IDs and 864 other placements** |

- Original side equals 2,869 + 3,450 = 6,319. Expanded side equals 2,869 + 3,450 + 864 = 7,183. There are zero database-only paths and zero entirely new normalized names among expanded placements.
- The 864 other placements affect 817 staging groups. For 783 there is one same-name DB row, for 71 there are two, and for 10 there are three. For example, Precast kerb appears under Roads, pavements and transport infrastructure in the expansion. The existing `mat_000149` is in another subcategory. This requires an application decision.
- Expanded placements contain 5,932 normalized names. The reviewed Athangudi grouping associates four names with one proposed identity, yielding 5,929 source-backed groups. Adding 206 proposals yields **6,135**. Every source-backed group has at least one existing placement. Matching only the proposed primary display path would miss 207 names, including the renamed Athangudi group.
- The database has zero duplicate exact or normalized triples. There are 373 repeated normalized DB names, with 359 used twice and 14 three times. The workbook has 4,813 single-placement groups and **1,116** repeated groups. Of those, 743 span subcategories within one category and 373 span multiple categories. The workbook explicitly reviews one alias group and leaves 1,115 for identity review. Similarity does not establish duplication.

## Athangudi and search findings

Workbook group `M-38A2AF5B67E2`, Material Master row 274, proposes “Athangudi handmade floor tiles”, a finished flooring product. Evidence key `E-2A18BFFC7BEB`. It has six placements, four source names and five existing material IDs. No product, variant or SKU is linked.

| Original expanded row | Material ID | Category / subcategory | Source name | PG unit |
| ---: | --- | --- | --- | --- |
| 806 | mat_001373 | cat_002 / sub_0041 | Athangudi handmade tile | Sq.Ft |
| 3,106 | mat_002060 | cat_002 / sub_0054 | Athangudi tile | Sq.Ft |
| 3,136 | mat_002090 | cat_002 / sub_0054 | Athangudi cement tile | Bags |
| 3,232 | mat_002167 | cat_002 / sub_0057 | Athangudi tile flooring | Sq.Ft |
| 6,621 | mat_001224 | cat_001 / sub_0037 | Athangudi cement tile | Bags |
| 6,708 | Unmatched | Interior / Decorative joinery and surfaces | Athangudi tile | Unknown |

The two cement tile placements are Exterior / Traditional and regional materials and Interior / Traditional Indian and regional interiors. Both are `Unit` in the legacy and public snapshots. Their PostgreSQL `Bags` value needs verification. The two IDs have no local vendor-material mappings or procurement line references. The reviewed alias supports grouping search results. It does not prove a shared SKU or authorize a merge.

**Two independent search issues are established.** The committed [Next.js route](../../apps/web/src/app/api/v1/catalogue/materials/route.ts) used substring matching and alphabetical order, which reproduced the two tiles first. The committed [FastAPI list](../../apps/api/src/modules/catalogue.py) used substring matching with ID order. Neither used full-text ranking. Existing uncommitted work adds scoring before pagination, but the [web scorer](../../apps/web/src/lib/catalogue-search.ts) and [Python scorer](../../apps/api/src/core/catalogue_search.py) still use special cement logic and accept material aliases as keywords. The public fallback lacks the PostgreSQL aliases.

Each of “PPC Cement”, “OPC 53 Cement” and “Simintu” maps to **exactly the same 85 IDs** as the case-insensitive “cement” substring in the material name. This includes both tiles, cement machinery and `mat_000204` Reinforcement steel bar. Together the three labels account for 255 of 290 alias rows. Seventy-two of these 85 materials have unit Bags. The assignment pattern is measurable. Its original authoring process and any production impact remain unverified. No aliases or units were changed.

## Candidates and evidence

- Coverage Additions proposes 206 names across nine new category/subcategory pairs in six existing categories. No normalized name is present in the DB or its alias strings. The candidate families are machinery spare parts (57), renovation and repair (39), horticulture and garden supplies (38), tools and equipment (24), electrical, plumbing and energy consumables (23), installation consumables and fasteners (19) and evidence-backed material (6). A generic “Cement” candidate may overlap with existing cement types. Check semantic scope before adding it.
- Material Master has 5,891 source-only groups, 196 proposals pending checks, 30 groups with product relationship evidence and 18 with material-type evidence. Of the 206 proposals, ten have product links covering 17 product lines and six options. All 6,135 groups are on hold.
- Brands contains 156 candidate labels and 24 with manufacturer evidence. Products contains 50 lines across 34 groups and 24 brands. Three have global evidence pending India checks. Variants contains 42 options across 18 products. All supplied product-to-material, brand, option-parent and product/option evidence keys resolve within the workbook. No orderability or stock inference follows.
- Aliases contains 765 spelling/case candidates, 12 reviewed entries and four candidates requiring scope review. None of the 12 reviewed strings is an exact normalized match to an existing PG alias string. Brand Family Leads contains 212 leads. Evidence contains 51 rows and Original Product Evidence retains nine leads. Standards contains 17 type references and Variant Templates contains 35 templates. No licence or SKU validation was undertaken.
- Services contains 180 proposals and Rentals 47. Supplier Intake and Vendor Offers each have a pending-input placeholder, yielding zero supplied suppliers or approved offers. The test database’s own pending listings are independent.

## Procurement history

| Local source | Requirements / lines | RFQs / lines | Quotes / lines | POs / lines |
| --- | ---: | ---: | ---: | ---: |
| PostgreSQL test | 6 / 5 | 6 / 5 | 5 / 5 | 5 / 5 |
| Legacy SQLite | 200 / 265 | 24 / 65 | 32 / 84 | 11 / 22 |

In PostgreSQL all five RFQ, quote and PO lines resolve to requirement lines. The material, brand, product, variant and orderable-variant selections are null on all requirement, quotation and PO lines. No catalogue material can be attributed by ID.

In SQLite 16 requirement lines reference four materials. Topsoil `mat_000001` has two, Plain cement concrete `mat_000036` has twelve, Red clay brick `mat_000165` has one and Cold applied road marking paint `mat_000492` has one. The database CSV lists their line IDs. None flows to an RFQ line. All 65 RFQ lines resolve to requirements lacking material IDs. All 84 quotation lines lack a requirement-line ID. The 22 PO lines link to quote lines, so the material chain stops there. These are **unattributed** historical snapshots. Preserve them without inferring an ID from text.

## Model and migration gaps

At the PostgreSQL merge head, the inspected catalogue and procurement line models agree with the database on column names, lengths, nullability and declared index column coverage. Four ORM foreign keys are absent from the actual constraints.

| Missing foreign keys | Migration finding |
| --- | --- |
| `catalogue_product_evidence.variant_id` and `.orderable_variant_id` | [0037 catalogue](../../packages/db/alembic/versions/0037_catalogue_hierarchy.py) creates nullable strings before the target tables, without the constraints declared by the hierarchy models. |
| `quote_line_items.material_id` and `purchase_order_items.material_id` | [0037 procurement](../../packages/db/alembic/versions/0037_procurement_lifecycle.py) can create these columns without FKs. The catalogue migration creates FKs only when adding a missing column. [0041](../../packages/db/alembic/versions/0041_procurement_catalogue_merge.py) merges heads without repairing these constraints. [Commercial models](../../packages/db/models/commercial.py) declare both. |

The root SQLite file also predates material codes, the active flag, grade, aliases and the normalized hierarchy. It cannot validate the current connected catalogue on its own.

## Verification and next decision

The audit checked source row lineage, counts and unique keys, placement coverage, duplicate grouping, parent consistency, workbook evidence links, historical line references, held status and source integrity. It read PostgreSQL metadata and rows without applying migrations or running imports. No C2–C14 tests or catalogue changes were performed.

**Manual checks** on the isolated working-tree preview at [127.0.0.1:3017/catalogue](http://127.0.0.1:3017/catalogue). It uses the public snapshot with no database credentials. HTTP checks returned 200 for the page, ten categories and 6,319 materials. Both category-specific requests below returned one expected ID.

1. Open the page with no search or filters. Confirm the total is 6,319. Search for “Athangudi cement tile”. Confirm two records and distinct category paths.
2. Choose Exterior and Traditional and regional materials. Hover over the material link and confirm it ends in `mat_001224`.
3. Choose Interior and Traditional Indian and regional interiors. Confirm the link ends in `mat_002090`. Clear filters and search to return to the full list.
4. In the database CSV filter to these two IDs. Compare their PostgreSQL aliases and units with the snapshot. In the source CSV filter `staging_group` to `M-38A2AF5B67E2` and keep rows with an original expanded row. Confirm six placements and one missing path. The website alone cannot verify PG aliases.

**Recommended next changes after acceptance** — preserve every material ID and model reviewed identities and placements separately. Review the 864 alternative paths and 206 proposals before creating anything. Check orphaned references before proposing a small additive FK repair. Validate units and broad aliases against material type before allowing them to drive search. Keep source-only groups, unverified options and vendor offers held. A production comparison, supplier verification and any live import remain outside C1. No commit, push or deployment has occurred.
