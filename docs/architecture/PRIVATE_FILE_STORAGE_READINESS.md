# Connect and Build — private catalogue/document storage

## Current behaviour and temporary limits

The hosted web application uses PostgreSQL for structured procurement data. Catalogue
originals uploaded through the Next.js API are private Base64 text in
`catalogue_submissions.source_content_base64`; metadata is in
`vendor_import_batches.storage_*`. This is **not** a configured object-storage
bucket. Existing originals are not deleted or made public.

Base64 expands bytes by about one third. A 3 MiB file becomes 4 MiB of Base64,
leaving room for the JSON envelope under the hosted 4.5 MB function payload
limit. The web importer checks the file in the browser and validates it again on
the server. Preview/detail JSON must also fit below 4 MB; split oversized
catalogues into smaller files. Existing large originals stay intact and may
require migration for downloading. The catalogue source-file signed URL is
short-lived. It must never be converted into a permanent public link.

The catalogue upload's headers, original, legacy rows, extracted rows,
validation, audit record and acknowledgement now share one database
transaction. Edits, submission, review, mapping and publication are also
transactional; an aborted operation must not reveal half of its rows. An
optional `Idempotency-Key` on upload scopes a retry to the same supplier and input.
The existing vendor confirmation idempotency-key contract is separate.
The browser retains the current upload attempt's key while the page stays open.
Cross-page retries should first check existing import history. Existing legacy
batches with mismatched source and extracted row counts return a controlled
conflict on details/confirmation/publication; the application does not fabricate
missing rows or delete originals. An administrator should audit those records.

## Proposed private object-storage migration

1. Select a private S3-compatible bucket in the approved hosting environment.
   Verify provider availability, pricing, region, billing and access policy
   before enabling anything. The existing FastAPI storage adapter is not proof
   that the Vercel/Next.js production path has a working bucket.
2. Keep all procurement records, audit logs and object references in the existing
   Neon PostgreSQL database. No second relational database is needed. Use a
   server-generated opaque object key, tenant/vendor scope, verified content
   type, byte length, SHA-256 checksum, creation time, scan status, and retention
   state. Add metadata through a reversible migration before code references it.
3. Upload directly from the authenticated browser to a constrained signed URL
   (do **not** proxy large binary bodies through a Vercel function). The
   initiation endpoint must bind the key to the authenticated organisation,
   allowed MIME types and expected size. Signed URLs expire quickly; no bucket
   list access, public ACL, or client storage credentials.
4. Complete the upload only after a server-side HEAD/checksum/size verification
   and malware scan in quarantine. Reject missing, oversized, malicious or
   mismatched files. Do not trust the client's file extension, MIME header or
   checksum alone. Do not make unsanitized HTML/SVG active content.
5. Run catalogue extraction as an authenticated, durable background job for
   large files. Store the job status and row counts, separate staging from
   publishable records, cap parser resources (archive expansion, rows, cells,
   text length), and make each step idempotent. Validate/match/preview and require
   supplier confirmation and admin approval before publication. A crash must
   leave a retryable status, not a successful partial import.
6. Reuse the existing owner/admin authorization to issue short-lived signed
   download URLs. Return `Content-Disposition: attachment`, safe filenames and
   private/no-store behavior. Keep originals, vendor evidence, finalized
   invoices, GRN evidence and PO PDFs private by organisation; public access
   only when explicitly intended.
7. Backfill legacy Base64 files in bounded, audited batches on an isolated
   database branch. Decode, calculate SHA-256, upload to the private bucket,
   retrieve/verify size and checksum, then transactionally set object metadata.
   Dual-read the old Base64 and new object paths during transition. Re-run
   interrupted batches safely; never overwrite a mismatching object or clear
   the Base64 original automatically. Retention/purge needs separate approval.
8. Test vendor ownership, admin permission, cross-tenant denial, expiry,
   malformed content, disallowed MIME, checksum mismatch, upload interruption,
   retry, publish rollback, downloadable originals and backup/restore on an
   isolated branch and test bucket before migrating production. Verify real
   hosted request and response limits; check storage growth and retention.
9. After validation, deploy the code and schema in order, migrate originals,
   compare row/object counts and checksums, and monitor failed jobs. Keep the
   old data until a documented restoration test and explicit deletion approval.

## Remaining deployment gates

No bucket, external queue, credentials, production migration, or storage
subscription is provisioned by this change. The relevant server-only endpoint,
region, bucket, service credentials, signing and scanning configuration must be
supplied by the chosen provider. Never put storage secrets in client-side
environment variables, logs or Git. Test full production deployment only after
approval. The private storage integration is a follow-up implementation, not a
claim that large-file upload has been deployed.
