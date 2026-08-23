import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PG_TYPE, propertyColumns, tableName, STANDARD_COLUMNS } from "../adapters/crmops/columns.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text" },
    { systemName: "ai_score", type: "number" },
    { systemName: "is_customer", type: "boolean" },
    { systemName: "last_seen", type: "date" },
    { systemName: "lifecycle_stage", type: "options" },
    { systemName: "buying_signals", type: "array" },
  ],
} as any;

describe("manifest to column model", () => {
  test("maps every manifest type to a concrete PG type", () => {
    assert.deepEqual(propertyColumns(manifest), [
      { name: "email", type: "text" },
      { name: "ai_score", type: "numeric" },
      { name: "is_customer", type: "boolean" },
      { name: "last_seen", type: "timestamptz" },
      { name: "lifecycle_stage", type: "text" },
      { name: "buying_signals", type: "jsonb" },
    ]);
  });

  test("options carries no CHECK constraint - option sets change", () => {
    assert.equal(PG_TYPE.options, "text");
  });

  test("a slug becomes a schema-qualified, sanitized table name", () => {
    assert.equal(tableName("contacts"), "crmops.contacts");
    assert.equal(tableName("support-tickets"), "crmops.support_tickets");
  });

  test("every table gets the sync + memorize contract", () => {
    const names = STANDARD_COLUMNS.map((c) => c.name);
    for (const required of [
      "record_key", "personize_record_id", "origin", "content_hash", "sync_state",
      "attempts", "next_attempt_at", "updated_at", "payload", "content", "memorize_mode", "batch_job_id",
    ]) {
      assert.ok(names.includes(required), `missing standard column ${required}`);
    }
  });

  test("a manifest property never collides with a standard column", () => {
    const clashing = { slug: "x", primaryKeyField: "id", properties: [{ systemName: "sync_state", type: "text" }] } as any;
    assert.throws(() => propertyColumns(clashing), /reserved/i);
  });

  test("crm_record_id and crm_source are deduped against their standard column, not rejected", () => {
    // contacts.json and companies.json already declare these two as CRM-sourced
    // properties (crm-writeback.ts reads crm_record_id to know which native CRM
    // record to PATCH) — the exact same meaning the standard column carries. A
    // manifest declaring them must not throw, and must not produce a duplicate
    // column definition in the generated CREATE TABLE.
    const manifest = {
      slug: "contacts",
      primaryKeyField: "email",
      properties: [
        { systemName: "email", type: "text" },
        { systemName: "crm_record_id", type: "text" },
        { systemName: "crm_source", type: "text" },
      ],
    } as any;
    assert.deepEqual(propertyColumns(manifest), [{ name: "email", type: "text" }]);
  });
});
