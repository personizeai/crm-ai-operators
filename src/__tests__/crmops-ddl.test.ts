import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createSchemaSql, createTableSql, addColumnSql, indexSql, triggerSql, eventTableSql } from "../adapters/crmops/ddl.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [{ systemName: "email", type: "text" }, { systemName: "ai_score", type: "number" }],
} as any;

describe("crmops DDL", () => {
  test("schema creation is idempotent", () => {
    assert.match(createSchemaSql(), /create schema if not exists crmops/i);
  });

  test("table creation is idempotent and includes standard + property columns", () => {
    const sql = createTableSql(manifest);
    assert.match(sql, /create table if not exists crmops\.contacts/i);
    assert.match(sql, /record_key text not null/i);
    assert.match(sql, /ai_score numeric/i);
  });

  test("column adds are idempotent so a manifest edit never destroys data", () => {
    const stmts = addColumnSql(manifest);
    assert.ok(stmts.every((s) => /add column if not exists/i.test(s)));
    assert.ok(stmts.some((s) => /ai_score numeric/i.test(s)));
  });

  test("nothing drops, renames or retypes user data", () => {
    const all = [createSchemaSql(), createTableSql(manifest), ...addColumnSql(manifest), ...indexSql(manifest), ...triggerSql(manifest)].join("\n");
    assert.doesNotMatch(all, /\bdrop\s+(table|column|schema)\b/i);
    assert.doesNotMatch(all, /\brename\b/i);
    assert.doesNotMatch(all, /\balter\s+column\b/i);
  });

  test("record_key is unique so upserts have a conflict target", () => {
    assert.ok(indexSql(manifest).some((s) => /unique index if not exists/i.test(s) && /record_key/.test(s)));
  });

  test("the queue is indexed on the columns the claim query filters", () => {
    assert.ok(indexSql(manifest).some((s) => /sync_state/.test(s) && /next_attempt_at/.test(s)));
  });

  test("the trigger re-enqueues on change but honours the suppression GUC", () => {
    const sql = triggerSql(manifest).join("\n");
    assert.match(sql, /current_setting\('crmops\.suppress', true\)/);
    assert.match(sql, /sync_state\s*:=\s*'pending'/);
  });

  test("the trigger records a row event and NOTIFYs so work can be triggered", () => {
    const sql = triggerSql(manifest).join("\n");
    assert.match(sql, /insert into crmops\.row_events/i);
    assert.match(sql, /pg_notify\('crmops_row_event'/i);
  });

  test("row_events carries what a dispatch route needs to decide", () => {
    const sql = eventTableSql();
    for (const col of ["entity", "record_key", "op", "changed_columns", "processed_at"]) {
      assert.match(sql, new RegExp(col, "i"));
    }
  });

  test("touch_row() is a single shared function whose body never bakes in a manifest's slug", () => {
    // crmops.touch_row() is ONE function shared by every crmops table's trigger — only
    // the trigger name is per-table. If a manifest's slug were baked into the function
    // BODY as a literal, then migrating multiple manifests in sequence would have each
    // `create or replace function` overwrite the previous one's body, leaving every
    // table's trigger pointing at a function whose row_events.entity reflects whichever
    // manifest was migrated last — not the table actually written to. Two different
    // manifests must therefore produce byte-identical function-definition statements.
    const contactsManifest = { ...manifest, slug: "contacts" };
    const dealsManifest = { ...manifest, slug: "deals" };

    const [contactsFnDef] = triggerSql(contactsManifest);
    const [dealsFnDef] = triggerSql(dealsManifest);

    assert.equal(contactsFnDef, dealsFnDef, "function-definition statement must be identical across manifests");
    assert.match(contactsFnDef, /create or replace function crmops\.touch_row\(\)/i);
    assert.match(contactsFnDef, /\blanguage plpgsql\b/i);
    assert.match(contactsFnDef, /TG_TABLE_NAME/);
    assert.doesNotMatch(contactsFnDef, /contacts/i, "function body must not contain a manifest slug as a literal");
    assert.doesNotMatch(contactsFnDef, /deals/i, "function body must not contain a manifest slug as a literal");
  });
});
