# C2.1 · Material alias review

## Evidence and scope

The C1 test database contained the exact 290 (ID, material ID, label, locale) tuples in the old [seed](../../packages/seed/data/material_aliases.json) at commit `cf4ad073169d41e1383eaa7b5b90d24e9efce28b`. The only tracked introduction of that JSON was `0075d50`. Step 5b of [seed_db.py](../../packages/seed/seed_db.py) accepted every tuple if the material existed and the pair was new. It did not validate identity, type or grade. Rerunning it could reintroduce bad mappings. Neither the repository nor its inspected history contains the script that originally computed those tuples.

Recomputing case-insensitive substrings over **all 6,319 names** reproduced all 17 original alias target sets. This is diagnostic evidence only. No substring participates in assigning an alias.

| Name fragment | Original aliases | IDs per alias | Active relationships before → after |
| --- | --- | ---: | ---: |
| cement | PPC Cement, OPC 53 Cement, Simintu | 85 | 255 → 10 |
| clay brick | Red Brick, Chengaal, Chamber Brick | 4 | 12 → 2 |
| emulsion | Interior Wall Paint, Plastic Paint | 5 | 10 → 3 |
| TMT bar | Sariya, Kambi, Rebar Steel | 1 | 3 → 2 |
| CPVC pipe | CPVC Plumbing Pipe, Hot Water Pipe | 3 | 6 → 3 |
| hollow concrete block | Hollow Block, Hollow Brick | 1 | 2 → 1 |
| solid concrete block | Solid Block, Cement Block | 1 | 2 → 1 |

The substring in “reinforcement” explains the binder links on `mat_000204`. Other examples include sand replacement apparatus, cement silos, emulsion sprayers, fireclay brick and both Athangudi cement tiles. Ordinary sand and electrical names showed no separate mass-assignment pattern. The old CPVC links all targeted pipes. Their hot-water suitability needs evidence.

[Migration 0008](../../packages/db/alembic/versions/0008_connected_catalogue.py) and [0037](../../packages/db/alembic/versions/0037_catalogue_hierarchy.py) establish the alias table and pair uniqueness. They do not generate these links. The [catalogue importer](../../catalogue_implementation/import_catalogue.py) queues pending aliases for review. The API reads the resulting data. Neither search scoring nor import of other entities was changed.

## Decisions

- **22 original relationships retained**, including the regional labels Chengaal, Sariya, Kambi and Simintu. Retain legacy locale values. Scope Simintu to the six existing placements for the three Portland binder groups reviewed in the workbook. Simintu itself is a legacy term.
- **268 original relationships quarantined**. The [review register](alias-review.csv) records every held alias ID, original material, locale and reason. Filter reasons starting with `review:` for the 37 uncertain mappings. The other 231 are identity mismatches.
- **30 relationships added** from all 12 reviewed Aliases entries on rows 34–37, 774–777 and 781–784. The seed stores their workbook source keys and C1 staging groups. Resolve only exact existing placements in [C1](../catalogue-c1/database-materials.csv). Skip normalized self-aliases. Four reviewed tile labels span five existing tile placements. None links to a cement binder. Keep the 765 spelling/case candidates and four scope candidates outside the active seed.
- The two retained OPC 53 Cement links resolve to Ordinary Portland cement, group `M-1FC4B964228A`. Workbook Variants rows 6 and 8 document grade 53 within that group. The two database materials carry no grade. Search locates a family only. A supplier, grade-specific item, pack or SKU cannot be inferred.
- No new material, brand, product or variant, no unit correction and no material merge. The 206 proposals remain outside PostgreSQL.

## Local rehearsal

The general seeder reads only the reviewed seed and validates entity, material ID, exact name and parent IDs. Use the separate [rehearsal command](../../packages/seed/reconcile_material_aliases.py) for an existing **disposable PostgreSQL 16 clone** of C1. Do not run the general seeder to repair an existing database.

Set `TEST_POSTGRES_DSN` privately to a loopback PostgreSQL clone on port 5432 with a name matching `nb_test_c21_[a-z0-9]+`. From the repository root run `python -m packages.seed.reconcile_material_aliases` for a rolled-back rehearsal. Use `--apply` only on that disposable clone. The command validates the 6,319 identities and the exact legacy rows. It keeps every original record, including held links, in `material_alias_records` with a hold reason. The original name `material_aliases` becomes an updatable view of the active six columns. The underlying key, foreign key and unique index remain in place. This local schema change is not an approved production migration. A deployment design would need to account for permissions and table introspection.

The first run on a fresh clone yields 268 held, 30 added and 52 active. A repeat changes zero rows. In the website clone all 77 non-alias tables had identical ordered row fingerprints before and after. The five existing line chains resolve. The original C1 requirement, quote and order lines have null material selections, so they do not prove a particular material was previously purchased.

## Search verification

Use the same working-tree search code before and after. The preview uses a read-only local PostgreSQL connection and disables snapshot fallback for the materials endpoint.

| Query | Before | After | What to check |
| --- | ---: | ---: | --- |
| PPC Cement | 85 | 2 | mat_000114 and mat_004889 |
| OPC 53 Cement | 85 | 2 | mat_000113 and mat_004888, family only |
| Simintu | 85 | 6 | OPC, PPC and PSC placements |
| Athangudi | 5 | 5 | Both original cement tile IDs retained |
| Athangudi cement tile | 2 | 5 | Two exact names first and three reviewed tile placements |
| Chengaal | 4 | 1 | Red clay brick |
| Plastic Paint | 5 | 2 | Acrylic emulsion paints |
| Interior Wall Paint | 12 | 8 | Only one actual alias. Other results use taxonomy and words |
| MCB | 0 | 1 | Miniature circuit breaker |
| RMC | 0 | 2 | Ready-mix concrete |
| CPVC | 4 | 4 | Three pipe aliases plus an actual CPVC hot-water pipe name |
| cement | 180 | 166 | The two tiles still match their own names at a lower score |

The material search endpoint returns both `aliases` and `match_reason`. A name, category or prefix match can still return an item without an alias. That is a separate ranking question for C4.

Run `python -m pytest -p no:cacheprovider tests/test_c21_material_aliases.py` on a fresh C1 clone. It performs the correction twice inside a rolled-back transaction and tests both FastAPI search routes. For the running preview set `C21_LOCAL_PORT` to its loopback port and run `node --test apps/web/tests/catalogue-aliases-pg.test.cjs apps/web/tests/integration-catalogue.test.cjs`. The live tests require actual alias arrays absent from the snapshot.
