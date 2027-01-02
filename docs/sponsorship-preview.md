# Connect and Build: fixed Diamond and capped category board (local preview)

## Approved model
- **Diamond ₹500 per calendar-month term**, independent from bidding. No recurring debit, no automatic rebid. Lower-priced packages are not implemented. Current test term is one calendar month from purchase in IST.
- Independent board per approved material subcategory or service category. Opening ₹10, minimum increase to own cumulative bid ₹10; a bidder may come in below the leader. Example ₹100 Gold, ₹80 Silver, ₹20 Bronze, ₹10 paid Top10. Whole rupees only: ₹10–₹489 or ₹499; ₹490–₹498 are reserved and rejected by both UI and server before debit. Minimum own raise is always ₹10: ₹489→₹499 valid, ₹480→₹499 valid (the quoted minimum skips the reserved range), ₹490→₹499 invalid. A first ₹499 bid is valid. A stale previously accepted ₹490–₹498 test bid has no eligible raise and cannot be used to freeze the board. Ties are earliest confirmed acceptance, then bid ID. A bid that cannot enter Top10 is rejected before debit.
- Board remains open across days until a confirmed cumulative **₹499**. That exact accepted instant freezes the whole Top10 (including unfilled positions) for 720 hours. Last accepted bid and freeze are committed atomically. The frozen snapshot contains immutable rank IDs. Only currently eligible active/public/catalogue-matched suppliers show; a missing rank stays missing, never promotes a lower rank. End-time is exclusive. At expiry the archived snapshot remains in history; the next board is empty until a first accepted ₹10+ bid. A stale cycle token cannot debit money.
- Test wallet: same-cycle past paid cumulative amount offsets a raise; unused test balance carries forward. Old used credit expires when the cycle ends. This is simulation; real provider, tax, refund/credit rollover policies require separate approval. Legacy day-scoped bid and ledger rows retained as history, not automatically converted into live ranked cycles.
- Paid rank and Diamond are not verification, delivery performance, customer reviews, or quote quality. No delivery/review metric exists on this sponsorship board and no rating is fabricated. Builder matching only reorders existing reviewed eligible recipients. No automatic RFQ sends or advertisements.

## Safe local preview
Use fresh loopback PostgreSQL DB `nb_test_sponsor_*`. Never use production env files/credentials. Override all DB URLs.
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
Apply Alembic to `0054_promotion_cycles`. Use disposable vendor administrator with one active public profile and approved catalogue mapping. Run `npm ci`, `npm run dev` from apps/web. Open Vendor Dashboard → Premium & Category Bidding; public board /vendors/featured. Test wallet rejects production/Vercel, non-loopback and non-test database names and mismatched current_database(), disabled flags, and non-vendor-admin sessions. Test payment references are excluded from regular discovery. Both flags stay OFF in production.

### Browser journey
1. Top up test ₹100/500/1,000; activate ₹500 Diamond. No real payment.
2. Choose category, A bids ₹100; B ₹80; C ₹20; D ₹10. Verify same cycle after midnight, no daily charge/reset.
3. Raise a lower bid (test charge only difference), fill ten ranks; reject outside-Top10, ₹490–₹498 and >₹499 without debit. Test ₹480→₹499 and ₹489→₹499 without lowering the ₹10 raise. Confirm ₹499 to lock all ranks for 30 days, including empty slots.
4. Try bidding while frozen; should reject. Hide/deactivate a frozen supplier and confirm rank gap remains. Snapshot and historical receipt remain. After simulated expiry board empty; old checkout conflict; new cycle starts at ₹10, no autocharge.
5. Verify private wallet and history isolation and unchanged verified badge.

POST /api/v1/sponsorship/test-wallet needs Idempotency-Key (16–80 ASCII alphanumeric/dash/underscore). GET with scope_kind/scope_id returns current cycle_token and expected debit inputs. Example body:
`{"kind":"bid","scope":{"kind":"material_subcategory","id":"<approved id>"},"cycle_token":"<exact GET token>","amount_paise":"2000","expected_debit_paise":"1000"}`.
Amounts are integer-paise strings. Replay exact body/key returns same receipt; key reused for different body conflicts. Other bodies: `{"kind":"topup","amount_paise":"10000"}`, `{"kind":"diamond"}`.
Transactions lock vendor and category rows, verify scope, current cycle, balance, cap and Top10 before debit, then freeze and persist rank snapshot and idempotent receipt atomically. No real checkout.

## Verification gates
Full web suite/typecheck/build. PG-gated sponsorship tests need separate fresh empty migrated test DBs: CB_SPONSORSHIP_TEST_DATABASE_URL and CB_SPONSORSHIP_WALLET_TEST_DATABASE_URL. Rehearse populated actual 0053→0054 migration. Check desktop/mobile browser locally. Do not enable flags, real payment, production migration, GitHub main deployment, or actual messaging without separate approval.
