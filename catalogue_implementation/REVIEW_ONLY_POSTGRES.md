# PostgreSQL review-only catalogue ingestion

Use `review_only_catalogue_pg.py` with the checked-in CSV exports. It validates the current 6,319 mapped canonical material identities including category, subcategory, names, specifications, units and active state. No material, alias, brand, product, product variant, orderable variant, product evidence or product link is activated or inserted. Only source-mapping/review metadata is recorded; a candidate is not a verified sellable item.

Install the isolated importer dependencies with `python -m pip install "psycopg[binary]" certifi`. Supply the PostgreSQL DSN through the hidden prompt or `CATALOGUE_REVIEW_DATABASE_URL`; never include credentials in arguments, source, or logs. For remote Neon, use the exact direct host and database with `sslmode=verify-full` and a trusted CA bundle. A local rehearsal database must be loopback and named `nb_test_*`.

Run from the repository root (dry run always rolls back):

```text
python catalogue_implementation/review_only_catalogue_pg.py --catalogue-dir catalogue_implementation --expected-host <exact-host> --expected-db <database> --allow-production
```

Use `--allow-production` only for explicitly authorized remote targets. After a successful dry-run, add `--apply` only after confirming the target database. The script requires the exact hostname/database and `APPLY REVIEW METADATA` at its prompts. The import is idempotent: duplicate exact mappings are skipped and conflicting mappings abort the entire transaction.

The current workbook contains 7,183 reconciled canonical candidates (6,319 existing materials and 864 unmatched), 3,450 spelling alias candidates, 212 brand candidates, nine product-evidence candidates and 26 **templates**, not verified SKUs. Manufacturer URLs and exact material/product relationships must be reviewed before any public activation. Do not infer availability, prices or SKU identifiers from a template.