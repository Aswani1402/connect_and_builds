# Connect and Build: premium and daily bidding (local preview)

## Approved product rules
- Diamond is a separate fixed **₹500 per calendar month** subscription; no recurring auto-debit. Other premium packages may range ₹100–₹500, but their prices/benefits are not yet configured. Paying a lower amount does not qualify for Diamond.
- Daily bidding opens at **₹10**, and every new leading cumulative bid must increase the highest eligible bid by at least **₹10**. No ₹500 daily policy cap. The independent board is scoped to a material subcategory or service category. Gold, Silver, Bronze and 4–10 are ranked by confirmed cumulative bids; ties in existing data use earlier acceptance.
- Day closes at midnight IST; confirmed old bids remain in history, not current rankings. The independent monthly subscription does not reset with the day.
- Simulation only: prior cumulative bid in the same category/day offsets a raise; unspent test balance carries forward. Previously used daily bid credit expires at midnight. This credit treatment is a proposed reversible simulation, not approved financial terms. Actual refunds, pricing for other packages, taxes and provider checkout require separate decisions.
- Matching uses approved catalogue mappings; builder recipient preview only reorders previously selected eligible IDs. No automatic RFQ sends or messaging in this release.

## Safe local preview
Use a fresh loopback PostgreSQL DB named `nb_test_sponsor_*`. Never use production .env files or credentials. Override all database variables explicitly.

```
DATABASE_URL=postgresql://postgres:<local_password>@127.0.0.1:5432/nb_test_sponsor_preview
DIRECT_URL=<same local URL>
DATABASE_URL_UNPOOLED=<same local URL>
LOCAL_SQL_ADAPTER=postgres
SPONSORED_DISCOVERY_ENABLED=1
SPONSORSHIP_TEST_WALLET_ENABLED=1
NODE_ENV=development
JWT_SECRET_KEY=<disposable secret, at least 16 characters>
RFQ_INVITE_SECRET=<disposable secret, at least 16 characters>
```

Apply Alembic through `0053_promotion_test_ledger`. Use a disposable vendor administrator with one active public vendor record, and an approved material/service mapping. Run `npm ci`, then `npm run dev` from apps/web. Sign in and open **Vendor Dashboard → Sponsorship**. Public board is **/vendors/featured**; both test flags must be off in production.

The test wallet API is closed in production builds, on Vercel, on non-loopback DBs, with non-test database names, or without both flags. It also verifies `current_database()`. The endpoints require a vendor administrator and derive vendor ownership from the signed session. Test references begin `TEST:` and are excluded from regular sponsorship discovery and private status when the wallet flag is off.

### Test sequence
1. Top up simulated ₹100, ₹500, or ₹1,000. No provider is contacted.
2. Activate Diamond using simulated ₹500; active term is one calendar month in IST. Repeating an active purchase is refused.
3. Choose an approved catalogue category. A first ₹10 bid succeeds; a concurrent competing ₹10 loses; next minimum is ₹20. A ₹20 previous bid raised to ₹30 costs only ₹10 in that day/category.
4. Reopen the public board: Diamond separate from daily Gold, Silver, Bronze and top 10.
5. Confirm test balance and history; old-day bid requests return conflict. No verification flag is changed.
6. Cross-tenant or non-admin signed sessions cannot access the private test wallet.

`POST /api/v1/sponsorship/test-wallet` requires `Idempotency-Key` (16–80 ASCII alphanumeric, dash, underscore). Body: `{"kind":"topup","amount_paise":"10000"}`, `{"kind":"diamond"}`, or `{"kind":"bid","scope":{"kind":"material_subcategory","id":"<approved id>"},"bid_day":"YYYY-MM-DD","amount_paise":"2000","expected_debit_paise":"1000"}`. Amounts are integer-paise strings. Repeat the exact request with the same key after uncertain outcome; changed payload with same key conflicts. Read current wallet and quote via GET with optional scope_kind/scope_id.

The ledger and sponsored records are written inside one PostgreSQL transaction with an authenticated vendor row lock, category row lock for bidding, current server clock recheck, balance check, and idempotent receipt. No test action modifies vendor verification or sends an RFQ. This is NOT a real-money wallet/payment gateway.

## Verification and promotion gates
- Run full web suites with no production variables. PostgreSQL-gated sponsorship tests need **separate fresh** migrated disposable databases: `CB_SPONSORSHIP_TEST_DATABASE_URL` and `CB_SPONSORSHIP_WALLET_TEST_DATABASE_URL`. Each requires a matching loopback test database.
- Verify populated 0051→0053 migration, current daily reset, monthly term, competing bid, replay and isolation. Use local browser to verify mobile/desktop.
- No real provider checkout, refunds, actual billing, automatic RFQs, SMS/WhatsApp, or production flag activation. Retain feature flags off; request approval separately for production migration/deployment and all real financial/notification activation.
