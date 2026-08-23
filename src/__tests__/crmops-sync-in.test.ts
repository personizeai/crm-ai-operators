import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { syncInBatch, upsertRowSql, shouldAdvanceWatermark, shapeRecord } from "../core/operations/impl/crmops-sync-in.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "job_title", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
  ],
} as any;

describe("crmops.sync-in", () => {
  test("upsert targets record_key and never updates CRM-owned columns", () => {
    const sql = upsertRowSql(manifest, ["ai_score"]);
    assert.match(sql, /on conflict \(record_key\) do update/i);
    assert.match(sql, /ai_score = excluded\.ai_score/i);
    assert.doesNotMatch(sql, /job_title/, "CRM-owned columns must not appear in the update set");
  });

  test("insert carries the primary key column so a new row is never NULL-identity", () => {
    // Without this, a Personize record with no matching PG row inserts with a
    // NULL email; sync-out then claims it, recordKeyOf returns undefined, and
    // the row is marked failed forever.
    const sql = upsertRowSql(manifest, ["ai_score"]);
    assert.match(sql, /insert into crmops\.contacts \(record_key, origin, email, ai_score\)/i);
    assert.doesNotMatch(sql, /email = excluded\.email/i, "an existing row's identity must never be overwritten inbound");
  });

  test("only AI-derived properties are written back", async () => {
    const writes: any[] = [];
    await syncInBatch(manifest, [{ email: "ada@acme.com", properties: { email: "x@y.com", job_title: "CEO", ai_score: 91 } }], {
      upsert: async (recordKey, values) => { writes.push({ recordKey, values }); },
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].recordKey, "ada@acme.com");
    assert.deepEqual(writes[0].values, { ai_score: 91 });
  });

  test("a record with no AI-derived properties is not written at all", async () => {
    const writes: any[] = [];
    const result = await syncInBatch(manifest, [{ email: "ada@acme.com", properties: { job_title: "CTO" } }], {
      upsert: async (k, v) => { writes.push({ k, v }); },
    });
    assert.equal(writes.length, 0);
    assert.equal(result.skipped, 1);
  });

  test("a record that cannot be keyed is skipped and counted, not thrown", async () => {
    const result = await syncInBatch(manifest, [{ properties: { ai_score: 5 } }], { upsert: async () => undefined });
    assert.equal(result.skipped, 1);
    assert.equal(result.written, 0);
  });

  test("one failing upsert is isolated - the rest of the batch still lands", async () => {
    const writes: string[] = [];
    const result = await syncInBatch(
      manifest,
      [
        { email: "bad@acme.com", properties: { ai_score: 1 } },
        { email: "good@acme.com", properties: { ai_score: 2 } },
      ],
      {
        upsert: async (recordKey) => {
          if (recordKey === "bad@acme.com") throw new Error("invalid input syntax for type json");
          writes.push(recordKey);
        },
      },
    );
    assert.deepEqual(writes, ["good@acme.com"]);
    assert.equal(result.failed, 1);
    assert.equal(result.written, 1);
  });
});

describe("crmops.sync-in shapeRecord", () => {
  test("unwraps the Result/History property envelope", () => {
    const shaped = shapeRecord({
      properties: { ai_score: { Result: 91 }, pain_points: { History: [{ Value: ["cost", "latency"] }] } },
    });
    assert.equal(shaped.properties.ai_score, 91);
    assert.deepEqual(shaped.properties.pain_points, ["cost", "latency"]);
  });

  test("identity living only in crm_keys.websiteUrl still becomes a domain property", () => {
    // A companies record keyed only by crm_keys.websiteUrl would otherwise never
    // be matched by recordKeyOf (primaryKeyField "domain") and be skipped silently.
    const shaped = shapeRecord({ crm_keys: { websiteUrl: "acme.com" }, properties: { ai_score: { Result: 7 } } });
    assert.equal(shaped.properties.domain, "acme.com");
    assert.equal(shaped.properties.website_url, "acme.com");

    const companies = { slug: "companies", primaryKeyField: "domain", properties: [
      { systemName: "domain", type: "text", source: "crm" },
      { systemName: "ai_score", type: "number", source: "inferred" },
    ] } as any;
    const writes: any[] = [];
    return syncInBatch(companies, [shaped], { upsert: async (k, v) => { writes.push({ k, v }); } }).then(() => {
      assert.equal(writes.length, 1, "the record must be keyed and written, not skipped");
      assert.equal(writes[0].k, "acme.com");
    });
  });

  test("crm_keys.email aliases onto email without clobbering a real property", () => {
    assert.equal(shapeRecord({ crm_keys: { email: "a@b.com" } }).properties.email, "a@b.com");
    assert.equal(
      shapeRecord({ crm_keys: { email: "alias@b.com" }, properties: { email: { Result: "real@b.com" } } }).properties.email,
      "real@b.com",
    );
  });
});

describe("shouldAdvanceWatermark", () => {
  test("advances when the fetch came in under the page limit", () => {
    assert.equal(shouldAdvanceWatermark(3, 500, false), true);
  });

  test("does not advance when the fetch hit the page limit exactly", () => {
    assert.equal(shouldAdvanceWatermark(500, 500, false), false);
  });

  test("does not advance when somehow over the limit", () => {
    assert.equal(shouldAdvanceWatermark(501, 500, false), false);
  });

  test("does not advance when the fetch itself failed, regardless of record count", () => {
    assert.equal(shouldAdvanceWatermark(0, 500, true), false);
  });

  test("a failed fetch overrides an otherwise-advancing record count", () => {
    assert.equal(shouldAdvanceWatermark(3, 500, true), false);
  });

  // crmops-sync-in.ts's run() combines syncInBatch's result with shouldAdvanceWatermark
  // via `fetchFailed || res.failed > 0` — a per-record upsert failure must gate the
  // watermark exactly like a whole-fetch failure does, since either way something
  // that changed was not actually captured. run() itself performs real I/O (DB writes,
  // SDK fetch) and isn't unit-tested elsewhere in this file (only its pure helpers
  // are); this test proves the composition of the two real, already-tested functions
  // the fix relies on, without needing to stand up run()'s full DB/SDK plumbing.
  test("a per-record upsert failure (syncInBatch's res.failed) gates the watermark the same way a fetch failure does", async () => {
    const result = await syncInBatch(
      manifest,
      [
        { email: "bad@acme.com", properties: { ai_score: 1 } },
        { email: "good@acme.com", properties: { ai_score: 2 } },
      ],
      {
        upsert: async (recordKey) => {
          if (recordKey === "bad@acme.com") throw new Error("invalid input syntax for type json");
        },
      },
    );
    assert.equal(result.failed, 1, "one record must have failed to upsert");

    // This mirrors the exact call-site expression in crmops-sync-in.ts's run().
    const fetchFailed = false;
    assert.equal(
      shouldAdvanceWatermark(2, 500, fetchFailed || result.failed > 0),
      false,
      "the watermark must not advance when any record in the batch failed to upsert, even though the fetch itself succeeded and stayed under the page limit",
    );
  });
});
