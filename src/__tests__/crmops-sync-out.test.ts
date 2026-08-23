import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS } from "../core/operations/registry.js";
import { syncOutBatch, identityFieldFor } from "../core/operations/impl/crmops-sync-out.js";
import { contentHash } from "../adapters/crmops/rows.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
  ],
} as any;

function deps(over: Partial<any> = {}) {
  const calls = { properties: [] as any[], bulk: [] as any[], synced: [] as any[], failed: [] as any[], batched: [] as any[] };
  return {
    calls,
    deps: {
      saveProperties: async (p: any) => { calls.properties.push(p); return { recordId: "REC#1" }; },
      saveBulk: async (items: any[]) => { calls.bulk.push(items); return { jobId: "job_1", accepted: items.length }; },
      markSynced: async (...a: any[]) => { calls.synced.push(a); },
      markFailed: async (...a: any[]) => { calls.failed.push(a); },
      markBatchQueued: async (...a: any[]) => { calls.batched.push(a); },
      ...over,
    },
  };
}

describe("crmops.sync-out", () => {
  test("is registered and does not need managed sync", () => {
    const op = OPERATIONS["crmops.sync-out"];
    assert.ok(op, "crmops.sync-out must be registered");
    assert.equal(op.requires?.includes("managedSync") ?? false, false);
  });

  test("an unchanged row is skipped instead of resent", async () => {
    const row: any = { id: 1, email: "ada@acme.com", ai_score: 73, memorize_mode: "auto" };
    row.content_hash = contentHash(manifest, row);
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [row], d);
    assert.equal(calls.properties.length, 0, "unchanged rows must not be written");
    assert.equal(result.skipped, 1);
  });

  test("a content-free row takes the model-free properties lane", async () => {
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [{ id: 2, email: "grace@acme.com", ai_score: 88, content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(calls.bulk.length, 0, "must not spend tokens on a properties-only row");
    assert.equal(calls.properties[0].recordKey, "grace@acme.com");
    // ai_score is Personize-owned (source: inferred) and is deliberately NOT
    // re-sent outbound — see rows.ts rowToProperties.
    assert.deepEqual(calls.properties[0].properties, { email: "grace@acme.com" });
    assert.equal(result.written, 1);
  });

  test("rows with content go out as ONE batched bulk request", async () => {
    const rows = [
      { id: 3, email: "a@acme.com", content: "Ada is CTO", content_hash: "stale", memorize_mode: "auto" },
      { id: 4, email: "b@acme.com", content: "Bo is VP", content_hash: "stale", memorize_mode: "auto" },
    ];
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, rows, d);
    assert.equal(calls.bulk.length, 1, "one request for the whole batch, not one per row");
    assert.equal(calls.bulk[0].length, 2);
    assert.equal(result.batched, 2);
    assert.equal(calls.batched.length, 2, "each row is parked against the job id");
  });

  test("the bulk payload carries identity and content per item", async () => {
    const { calls, deps: d } = deps();
    await syncOutBatch(manifest, [{ id: 5, email: "c@acme.com", content: "Note", content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(calls.bulk[0][0].email, "c@acme.com");
    assert.equal(calls.bulk[0][0].content, "Note");
  });

  test("a row can force the properties lane even when it has content", async () => {
    const { calls, deps: d } = deps();
    await syncOutBatch(manifest, [{ id: 6, email: "d@acme.com", content: "ignored", content_hash: "stale", memorize_mode: "properties" }], d);
    assert.equal(calls.bulk.length, 0);
    assert.equal(calls.properties.length, 1);
  });

  test("one bad properties row fails alone and the batch continues", async () => {
    const { calls, deps: d } = deps({
      saveProperties: async (p: any) => {
        if (p.recordKey === "a@acme.com") throw new Error("gateway 500");
        return { recordId: "REC#9" };
      },
    });
    const result = await syncOutBatch(manifest, [
      { id: 7, email: "a@acme.com", ai_score: 1, content_hash: "stale", memorize_mode: "auto" },
      { id: 8, email: "b@acme.com", ai_score: 2, content_hash: "stale", memorize_mode: "auto" },
    ], d);
    assert.equal(result.failed, 1);
    assert.equal(result.written, 1);
    assert.equal(calls.failed.length, 1);
  });

  test("a failed bulk request fails every row in it, not silently nothing", async () => {
    const { calls, deps: d } = deps({ saveBulk: async () => { throw new Error("bulk 503"); } });
    const result = await syncOutBatch(manifest, [
      { id: 9, email: "e@acme.com", content: "x", content_hash: "stale", memorize_mode: "auto" },
      { id: 10, email: "f@acme.com", content: "y", content_hash: "stale", memorize_mode: "auto" },
    ], d);
    assert.equal(result.failed, 2);
    assert.equal(calls.failed.length, 2);
  });

  test("a repeatedly-failing bulk batch backs off on its real attempts count", async () => {
    const { calls, deps: d } = deps({ saveBulk: async () => { throw new Error("bulk 503"); } });
    await syncOutBatch(manifest, [
      { id: 12, email: "g@acme.com", content: "x", content_hash: "stale", memorize_mode: "auto", attempts: 6 },
    ], d);
    assert.equal(calls.failed[0][3], 6, "must use the row's attempts, not a hardcoded 1, or backoff never grows");
  });

  test("a row with no primary key value is failed, not silently dropped", async () => {
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [{ id: 11, email: null, ai_score: 9, content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(result.failed, 1);
    assert.match(calls.failed[0][2], /primary key|record_key/i);
  });
});

describe("crmops.sync-out identity field", () => {
  const companies = {
    slug: "companies",
    primaryKeyField: "domain",
    crmSync: { entityType: "company" },
    properties: [
      { systemName: "domain", type: "text", source: "crm" },
      { systemName: "industry", type: "text", source: "crm" },
    ],
  } as any;

  test("companies key on websiteUrl, contacts on email", () => {
    // Every other operation in this repo resolves companies by websiteUrl
    // (act-notify-rep-handoff, generate-meeting-brief, generate-proposal, ...).
    // Sending a domain as `email` would create a second, unreachable record.
    assert.equal(identityFieldFor("company"), "websiteUrl");
    assert.equal(identityFieldFor("contact"), "email");
  });

  test("the memorize-lane item keys a company by websiteUrl, never email", async () => {
    const { calls, deps: d } = deps();
    await syncOutBatch(companies, [
      { id: 20, domain: "acme.com", industry: "SaaS", content: "Acme is hiring", content_hash: "stale", memorize_mode: "auto" },
    ], d);
    const item = calls.bulk[0][0];
    assert.equal(item.websiteUrl, "acme.com");
    assert.equal("email" in item, false, "a domain must never be sent as an email");
    assert.equal(item.entityType, "company");
  });
});
