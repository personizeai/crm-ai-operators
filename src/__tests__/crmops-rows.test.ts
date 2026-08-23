import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { rowToProperties, personizeOwned, propertiesToRow, contentHash, recordKeyOf, laneFor } from "../adapters/crmops/rows.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "job_title", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
    { systemName: "buying_stage", type: "text", source: "extracted" },
  ],
} as any;

describe("crmops row mapping", () => {
  test("outbound sends every non-null CRM-owned property", () => {
    const props = rowToProperties(manifest, { email: "ada@acme.com", job_title: "CTO", ai_score: null, sync_state: "pending" });
    assert.deepEqual(props, { email: "ada@acme.com", job_title: "CTO" });
  });

  test("outbound never re-sends a Personize-owned property back to Personize", () => {
    // ai_score/buying_stage are written INTO this table by sync-in. Pushing them
    // back out would overwrite a fresher Personize-side value with a stale local
    // copy — "one column, one direction of truth, always".
    const props = rowToProperties(manifest, {
      email: "ada@acme.com", job_title: "CTO", ai_score: 91, buying_stage: "Evaluation",
    });
    assert.equal("ai_score" in props, false, "inferred properties are Personize-owned and must not go outbound");
    assert.equal("buying_stage" in props, false, "extracted properties are Personize-owned and must not go outbound");
    assert.deepEqual(props, { email: "ada@acme.com", job_title: "CTO" });
  });

  test("sync metadata never leaks into Personize properties", () => {
    const props = rowToProperties(manifest, { email: "a@b.com", content_hash: "x", attempts: 3, payload: {} });
    assert.equal("content_hash" in props, false);
    assert.equal("attempts" in props, false);
  });

  test("crm_record_id and crm_source DO reach Personize when the manifest declares them", () => {
    // contacts.json/companies.json declare both as CRM-sourced properties, and
    // crm-writeback.ts reads crm_record_id on the Personize side to know which
    // native CRM record to PATCH. They live in STANDARD_COLUMNS too, but that
    // must not make rowToProperties treat them as internal bookkeeping.
    const withCrmIdentity = {
      slug: "contacts",
      primaryKeyField: "email",
      properties: [
        { systemName: "email", type: "text", source: "crm" },
        { systemName: "crm_record_id", type: "text", source: "crm" },
        { systemName: "crm_source", type: "text", source: "crm" },
      ],
    } as any;
    const props = rowToProperties(withCrmIdentity, { email: "a@b.com", crm_record_id: "0031234", crm_source: "HubSpot", attempts: 2 });
    assert.deepEqual(props, { email: "a@b.com", crm_record_id: "0031234", crm_source: "HubSpot" });
  });

  test("only AI-derived properties are Personize-owned", () => {
    assert.deepEqual(personizeOwned(manifest).sort(), ["ai_score", "buying_stage"]);
  });

  test("inbound never overwrites CRM-owned columns", () => {
    const row = propertiesToRow(manifest, { email: "hacked@evil.com", job_title: "CEO", ai_score: 91, buying_stage: "Evaluation" });
    assert.deepEqual(row, { ai_score: 91, buying_stage: "Evaluation" });
  });

  test("the hash covers business data and ignores sync metadata", () => {
    const a = contentHash(manifest, { email: "a@b.com", job_title: "CTO", attempts: 1, updated_at: "2026-01-01" });
    const b = contentHash(manifest, { email: "a@b.com", job_title: "CTO", attempts: 99, updated_at: "2026-06-06" });
    assert.equal(a, b, "sync metadata must not change the hash");
    assert.notEqual(a, contentHash(manifest, { email: "a@b.com", job_title: "CEO" }));
  });

  test("the hash ignores Personize-owned columns, since sync-out never sends them", () => {
    // sync-in writes ai_score locally; that must not make sync-out think the row
    // changed and re-send it (it wouldn't send ai_score anyway).
    const a = contentHash(manifest, { email: "a@b.com", job_title: "CTO", ai_score: 5 });
    const b = contentHash(manifest, { email: "a@b.com", job_title: "CTO", ai_score: 99 });
    assert.equal(a, b);
  });

  test("the hash covers content, so edited raw text is re-memorized", () => {
    const a = contentHash(manifest, { email: "a@b.com", content: "first draft" });
    const b = contentHash(manifest, { email: "a@b.com", content: "second draft" });
    assert.notEqual(a, b);
  });

  test("record_key comes from the manifest primary key, normalized", () => {
    assert.equal(recordKeyOf(manifest, { email: "  Ada@ACME.com " }), "ada@acme.com");
    assert.equal(recordKeyOf(manifest, {}), undefined);
  });

  test("lane is decided by content, and can be forced per row", () => {
    assert.equal(laneFor({ memorize_mode: "auto" }), "properties");
    assert.equal(laneFor({ memorize_mode: "auto", content: "Ada is CTO" }), "memorize");
    assert.equal(laneFor({ memorize_mode: "properties", content: "ignored" }), "properties");
    assert.equal(laneFor({ memorize_mode: "memorize", content: "Ada is CTO" }), "memorize");
  });

  test("forcing memorize with no content falls back rather than sending an empty extraction", () => {
    assert.equal(laneFor({ memorize_mode: "memorize", content: null }), "properties");
  });
});
