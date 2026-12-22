# Catalogue search and record review

## Findings

The committed Next.js route reproduced the reported order on the local snapshot. A case-insensitive substring could appear anywhere in the name, spec, code, grade or material alias. The route tried a trailing-s variation, then sorted alphabetically before applying limit and offset. That placed both Athangudi rows before Calcium aluminate cement and Cement concrete pavement. It also matched the end of “reinforcement”. Searching for the contiguous phrase “OPC cement” missed “Ordinary Portland cement”.

The page calls `/catalogue/materials` through `apps/web/src/lib/api.ts`. Same-origin requests use the Next.js route by default. A configured remote API can use FastAPI. Its committed materials list matched substrings in name, spec, code and aliases and ordered by ID. A separate FastAPI `/materials/search` handler had prefix, substring and fuzzy character-overlap scoring. The page did not use that handler. The bundled JSON fallback used substring matching in snapshot order. Existing uncommitted scoring changes still required the full phrase to pass the SQL filter and the FastAPI search decorator was missing. Both handlers now share the Python search implementation.

The inspected models define ordinary field and relationship indexes. Neither public list query used a full-text index, a text search vector or trigram similarity. The new queries still use a parameterized substring prefilter for candidates. Word matching and ranking run in the application before pagination. Broad queries can still scan many records and linked variants. No schema or index migration was applied.

## Results on the same 6,319 materials

“Before” replays the committed web substring and name order on a disposable SQLite copy, with ID as a tie-breaker for equal names. “After” uses the bundled snapshot and the two database-backed implementations on disposable SQLite. Counts are material IDs. Category matching increases recall, especially for broad searches.

| Query | Before | After |
| --- | --- | --- |
| cement | 85. Athangudi twice, Calcium aluminate, Cement concrete pavement | 163. The first 28 are construction cements. Ordinary Portland leads, then Portland pozzolana and Portland slag. Calcium aluminate ranks 7, Athangudi 126 and 127, and Cement concrete pavement 130. |
| construction cement | 0 | 28 construction cement records |
| OPC cement | 0 | 2 Ordinary Portland cement records, `mat_000113` and `mat_004888` |
| PPC cement | 0 | 2 Portland pozzolana cement records, `mat_000114` and `mat_004889` |
| white cement | 2 | Both exact matches retained, `mat_000117` and `mat_004892` |
| cement tile | 8 | 9. Both Athangudi records lead. Cement encaustic tile also matches. |
| Athangudi cement tile | 2 | Both exact names retained with separate category paths |
| concrete pavement | 7 | All seven direct names lead, followed by six weaker matches. Airfield concrete pavement and Cement concrete pavement remain first and second. |

## Athangudi review

| Field | Exterior | Interior |
| --- | --- | --- |
| Material ID | `mat_001224` | `mat_002090` |
| Canonical mapping | `cmat_656b98a44f8ff100` | `cmat_0bfd30acc83e6cac` |
| Source name | Athangudi cement tile | Athangudi cement tile |
| Category | `cat_001` Exterior | `cat_002` Interior |
| Subcategory | `sub_0037` Traditional and regional materials | `sub_0054` Traditional Indian and regional interiors |
| Material spec and unit | NULL, Unit | NULL, Unit |
| Linked product name/ID, brand ID, variant, SKU | Unavailable in snapshot | Unavailable in snapshot |
| Requirement lines / RFQs / quotations linked in local history | 0 / 0 / 0 | 0 / 0 / 0 |

**Classification** — The same material name was deliberately retained in two taxonomy contexts. Each normalized category, subcategory and name maps to exactly one existing material ID. The evidence cannot establish that these are the same orderable product, distinct variants, or a classification mistake. Retain both for domain review. The UI flags repeated normalized names in different contexts among matching results. The flag makes no claim about SKU identity.

[Database mapping](../catalogue_implementation/catalogue_db_material_mapping.csv) and [canonical materials](../catalogue_implementation/catalogue_canonical_materials.csv) record the two paths. [Duplicate review](../catalogue_implementation/catalogue_duplicate_review.csv) classifies both as `same_name_different_context` and requires manual review. Neither has an identified product or SKU in the supplied product evidence. The orderable-variant CSV contains templates. The legacy local database predates the brand, grade and product hierarchy tables or columns. Missing data cannot establish equality.

The local database was opened read-only and copied into memory. Its material IDs, names, category and subcategory IDs, units and specs matched the bundled file. All 10 categories, 184 subcategories, 6,319 materials and 272 vendors were present. No material had an inconsistent category/subcategory pair. There were 373 case-insensitive names spanning multiple subcategories. The history check covered 265 requirement lines, 24 RFQs with 65 lines and 32 quotations with 84 lines. It followed material IDs through requirement lines to RFQ and quote lines, checked RFQs via requirement and checked material-name snapshots. Production history and live PostgreSQL were not queried.

## Ranking and hierarchy

1. Exact normalized product and material names lead.
2. Product type and complete name terms follow. Word order and the final noun distinguish direct types from modifiers. The cement rule uses the two catalogue binder sections and Portland names. Ordinary Portland, pozzolana and slag lead within the binder group. OPC, PPC and PSC expand at query time only.
3. Brand, brand alias and manufacturer follow.
4. Specifications include material code, grade, product specs, variant attributes, orderable label and SKU.
5. Category and subcategory follow. A use of cement as a modifier alone, such as cement tile, ranks below this group for “cement”.
6. Descriptions and material/product aliases are broad keywords. Single-word partial autocomplete ranks last.

Search evaluates one category → subcategory → material type → brand → product → variant path at a time. An orderable must agree with the material, product and variant. Joined rows compete within the same material ID. A tie across variants does not select a specific variant. Different material IDs always remain separate. Results sort by score, normalized name and material ID before slicing. The snapshot has no linked products, so it cannot answer brand/product filters. The page shows the category path and available type and product information, cancels superseded requests and uses total count for pagination.

## Implementation and verification

- Web search uses [route.ts](../apps/web/src/app/api/v1/catalogue/materials/route.ts), [catalogue-search.ts](../apps/web/src/lib/catalogue-search.ts), [public-fallback.ts](../apps/web/src/lib/public-fallback.ts) and [catalogue/page.tsx](../apps/web/src/app/catalogue/page.tsx).
- Python uses [modules/catalogue.py](../apps/api/src/modules/catalogue.py) and [core/catalogue_search.py](../apps/api/src/core/catalogue_search.py).
- Existing [catalogue models](../packages/db/models/catalogue.py) supply Category, Subcategory, Material and MaterialAlias. [Hierarchy models](../packages/db/models/catalogue_hierarchy.py) supply Brand, BrandAlias, Manufacturer, CatalogueProduct, CatalogueProductAlias, CatalogueProductSpec, CatalogueProductVariant and CatalogueOrderableVariant. No model, foreign key, procurement or integration changes were made.
- [Shared examples](../tests/catalogue_search_cases.json) run through [Python tests](../apps/api/tests/test_catalogue_relevance.py) and [web tests](../apps/web/tests/catalogue-search.test.cjs). The web suite is registered in [package.json](../apps/web/package.json). Linked-product fixtures use Product Evidence rows 2 and 4 only in disposable databases. No catalogue import was run.

Final targeted runs passed 20 Python tests and 17 web tests, with zero failures. TypeScript and `git diff --check` passed. Warnings concerned Alembic configuration, SQLite datetime adapters and Node’s experimental SQLite module. The web SQL was exercised with Node SQLite and a mocked Neon adapter in the existing suite. A live PostgreSQL execution and browser walkthrough were outside these checks.

Run from the repository root, then switch to the web directory for Node commands.

```powershell
python -m pytest -p no:cacheprovider -q apps/api/tests/test_catalogue_relevance.py apps/api/tests/test_health_and_catalogue.py apps/api/tests/test_connected_catalogue_and_services.py
Set-Location apps/web
node --test tests/catalogue-search.test.cjs tests/integration-catalogue.test.cjs tests/route-parity.test.cjs
node node_modules/typescript/bin/tsc --noEmit --incremental false --pretty false
```
