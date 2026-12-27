# RFQ comparison updates on Vercel Hobby

A quotation is saved immediately and visible in the builder dashboard. For an
RFQ with a 60-minute collection window, the database creates incremental digest
checkpoints at 15, 30 and 45 minutes, and a final cumulative comparison at 60
minutes. A scheduler polls for due jobs; it does not send future checkpoints.
The existing dispatch route also retries due failed webhook deliveries. The
receiver must deduplicate stable event IDs, verify the signing secret, and
acknowledge signed events. A successful scheduler call is not proof that an
external receiver acknowledged delivery.

Vercel Hobby's legacy cron runs at most daily. Keep the existing daily fallback.
The opt-in GitHub Actions workflow checks the same authenticated due-only route
every five minutes, offset from the hour. Delivery is best-effort: scheduled
GitHub Actions can be delayed or dropped, and public-repository scheduled runs
are disabled after 60 days of repository inactivity. For strict production
delivery timing, choose a verified dependable scheduler or appropriate hosting
plan. Do not enable two frequent schedulers unnecessarily.

## Activate (project owner)

1. In the Vercel project, ensure the **Production** server-side environment
   variable `CRON_SECRET` has a strong random value. Never put it in a public
   variable, code, API key field, webhook signing secret field or chat. If
   creating/changing it, redeploy so the runtime receives it. Reuse the existing
   strong secret if one is already configured.
2. In GitHub repository **Settings > Secrets and variables > Actions**, add
   secret `CB_RFQ_CRON_SECRET` with the same value. This is not a builder API key.
3. Add repository variable `CB_RFQ_SCHEDULER_ENABLED` with value `true`. The
   workflow is inert until this explicit opt-in and only runs on main.
4. Under Actions, select **RFQ comparison and webhook scheduler** and **Run
   workflow** on main. Check for `Scheduler accepted` and nonnegative counts.
   Zero means no pending work was due; it does not prove external receipt.
5. Use a separate authorized test environment and an isolated synthetic RFQ,
   with a real HTTPS receiver configured for the same signing secret. After
   independent vendor submissions, verify 15/30/45 delta payloads and the final
   cumulative comparison, IDs/revisions, HTTP acknowledgement and retries.
   Never create synthetic RFQs in the live company merely to test scheduling.
6. Verify the next two scheduled runs and periodically review the integration
   activity page for actual delivery outcomes. Disable the workflow by setting
   the variable false if the service is retired or timing errors arise; daily
   Vercel fallback remains.

References:
- https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs
- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule

No scheduler credentials are committed. No external request is made by the
unit tests: run `python3 -m unittest scripts.tests.test_run_rfq_scheduler`.
