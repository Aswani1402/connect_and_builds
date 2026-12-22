const { test } = require("node:test");
const assert = require("node:assert/strict");
const { collectionFields } = require("../src/lib/rfq-collection.ts");

test("collection uses persisted UTC issue and deadline across time zones and reloads", () => {
  const row = {
    created_at: "2026-12-21 17:15:16.042525",
    collection_deadline: "2026-12-21 23:45:16.042525+05:30",
    collection_original_deadline: "2026-12-21 18:15:16.042525+00",
  };
  const fields = collectionFields(row);
  assert.equal(fields.collection_started_at, "2026-12-21T17:15:16.042525Z");
  assert.equal(Date.parse(fields.collection_deadline) - Date.parse(fields.collection_started_at), 3600000);
  assert.equal(Date.parse(fields.collection_original_deadline), Date.parse(fields.collection_deadline));
  assert.deepEqual(collectionFields(row), fields);
});

test("legacy RFQs do not receive a new deadline on read, and extensions are preserved", () => {
  const created_at = new Date("2026-12-21T17:15:16Z");
  assert.equal(collectionFields({ created_at }).collection_deadline, null);
  const extended = {
    created_at, collection_deadline: "2026-12-21T18:45:16Z",
    collection_original_deadline: "2026-12-21T18:00:16Z",
  };
  assert.equal(collectionFields(extended).collection_deadline, extended.collection_deadline);
  assert.equal(collectionFields(extended).collection_original_deadline, extended.collection_original_deadline);
});
