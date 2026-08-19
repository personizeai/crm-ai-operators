import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { syncInBatch, upsertRowSql, shouldAdvanceWatermark } from "../core/operations/impl/crmops-sync-in.js";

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
});
