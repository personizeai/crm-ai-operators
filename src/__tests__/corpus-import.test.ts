import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildImportRequest, type CorpusRow } from "../core/operations/impl/sync-call-transcripts-bulk.js";

const row: CorpusRow = {
  contact_email: "sarah@acme.com",
  company_domain: "acme.com",
  transcript: "Sarah said audit prep takes two weeks per quarter.",
  sent_at: "2026-08-01T10:00:00Z",
  conversation_id: "conv-1",
};

describe("buildImportRequest", () => {
  test("uses the v1.1 propertyMappings array, not the v1 properties object", () => {
    const req = buildImportRequest([row]) as any;
    assert.ok(Array.isArray(req.mapping.propertyMappings), "propertyMappings must be an array");
    assert.equal(req.mapping.properties, undefined, "v1 `properties` object must be gone");
  });

  test("uses `extract`, never the v1 `extractMemories`", () => {
    const req = buildImportRequest([row]);
    const serialised = JSON.stringify(req);
    assert.ok(!serialised.includes("extractMemories"), "v1 `extractMemories` must be gone");
    const transcript = req.mapping.propertyMappings.find((m) => m.source === "transcript");
    assert.equal(transcript?.extract, true, "transcript must opt into AI extraction");
  });

  test("does not extract from structured fields", () => {
    const req = buildImportRequest([row]);
    const callDate = req.mapping.propertyMappings.find((m) => m.source === "sent_at");
    assert.equal(callDate?.extract, false);
  });

  test("maps email so identity resolves", () => {
    const req = buildImportRequest([row]);
    const email = req.mapping.propertyMappings.find((m) => m.source === "contact_email");
    assert.equal(email?.target.propertyName, "email");
    assert.equal(email?.extract, false);
  });

  test("carries tier and dryRun under options, not at top level", () => {
    const req = buildImportRequest([row]) as any;
    assert.equal(req.tier, undefined);
    assert.equal(req.dryRun, undefined);
    assert.equal(req.options?.tier, "pro");
  });

  test("passes rows through unchanged", () => {
    const req = buildImportRequest([row]);
    assert.equal(req.rows.length, 1);
    assert.equal(req.rows[0].transcript, row.transcript);
  });
});
