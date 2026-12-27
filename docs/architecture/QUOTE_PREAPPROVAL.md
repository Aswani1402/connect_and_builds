# Quotation approval before purchasing

- Normal builder/buyer opens an RFQ comparison and reviews the current quotation.
- Within the company's existing automatic limit (default ₹50,000), the buyer may issue the PO normally.
- Above that limit, the comparison offers **Request Approval**. It saves the exact quotation ID, revision, total, requester, and timestamp without creating a PO.
- Existing same-company approvers find the request in Builder Dashboard → Approvals, review the comparison, and record one approval each. Default approval tiers: up to ₹5 lakh requires one approver; above ₹5 lakh requires two distinct approvers. Company-specific policy is evaluated at request, approval, and award.
- The buyer then issues the PO once all approvals are recorded. A single PostgreSQL award statement creates the PO, its line items, and its approval records. A stale, superseded, withdrawn, expired, cancelled, or rejected quotation is not eligible; a revised quotation requires its own request. A new approval request also blocks bypass by the legacy direct-award path.
- Previously supported direct approval / ERP selections without a quote approval request retain their existing PO-pending-approval contract. No new sign-in roles are introduced. External API selection does not automatically turn into a pre-PO portal request.

## Rollout
Migration `0049_quote_preapproval` is additive; deploy only after backup and migration rehearsal on a disposable PostgreSQL database, then migration on the approved deployment DB before new web code. The production migration has not been run in this patch. When integrating other pending migrations, coordinate the Alembic parent revision order. Do not downgrade production after approval requests have been recorded (downgrade drops request history).

## Verification
`apps/web/tests/security-regression.test.cjs` covers authorization and distinct approval counts through the Next dispatcher with a simulated database. The opt-in `apps/web/tests/quote-preapproval-pg.test.cjs` runs the real API dispatcher against a fresh migrated PostgreSQL instance, and must only use a loopback test DB whose name begins `cbtest_stage5`:
```sh
CB_STAGE5_TEST_DATABASE_URL="<disposable-loopback-db-url>" node --test apps/web/tests/quote-preapproval-pg.test.cjs
```
It seeds synthetic test records, so run on a new disposable database every time. Never use production credentials.
