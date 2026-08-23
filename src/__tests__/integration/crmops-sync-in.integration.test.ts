import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, seedGatewayRecord, closePool, uniqueKey, cleanupTestRows } from "./helpers.js";

describe("crmops.sync-in (live)", () => {
  after(async () => {
    await cleanupTestRows(["syncin", "ownership", "jsonb", "pkcol"]);
    await closePool();
  });

  test("pulls a real gateway record all the way into Postgres", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("syncin");
      const seeded = await seedGatewayRecord({ key, properties: { ai_score: 87 } });
      assert.equal(seeded.status, 200, "gateway seed must succeed");

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      const res = await crmopsSyncIn.run({ limit: 200 }, ctx);
      assert.equal(res.ok, true, `sync-in failed: ${res.summary}`);

      const rows = await pool.query(
        "select record_key, ai_score, origin from crmops.contacts where record_key = $1",
        [key],
      );
      // The regression this guards: run() once fed syncInBatch a record shape
      // with no `.properties` key, so EVERY real record was silently skipped
      // and this row never appeared - while all unit tests passed.
      assert.equal(rows.rowCount, 1, "the seeded record must land in crmops.contacts");
      // node-postgres returns numeric columns as strings.
      assert.equal(String(rows.rows[0].ai_score), "87");
      assert.equal(rows.rows[0].origin, "personize");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("never overwrites a CRM-owned column with Personize's copy", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("ownership");
      // A CRM-owned value that exists only locally.
      await pool.query(
        "insert into crmops.contacts (record_key, email, first_name, origin) values ($1, $1, $2, 'crm')",
        [key, "CRM Name"],
      );
      // first_name is source:"crm" (CRM-owned); ai_score is source:"inferred"
      // (Personize-owned). Personize claims a conflicting first_name plus its
      // own ai_score - only the ai_score may land.
      await seedGatewayRecord({ key, properties: { first_name: "Personize Name", ai_score: 42 } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      const rows = await pool.query(
        "select first_name, ai_score from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rows[0].first_name, "CRM Name", "a CRM-owned column must survive an inbound sync");
      assert.equal(String(rows.rows[0].ai_score), "42", "a Personize-owned column must be updated");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("stores an array-valued property as real jsonb, not a Postgres array literal", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("jsonb");
      await seedGatewayRecord({ key, properties: { pain_points: ["pricing", "onboarding"] } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      // The regression this guards: node-postgres serializes a bound JS array
      // as {"alpha","beta"} - a Postgres array literal, which is invalid jsonb.
      // Reading it back as jsonb proves it was encoded as JSON.
      const rows = await pool.query(
        "select pain_points from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rowCount, 1);
      const value = rows.rows[0].pain_points;
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      assert.deepEqual(parsed, ["pricing", "onboarding"]);
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("a newly inserted row carries its primary-key column, never a NULL identity", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("pkcol");
      await seedGatewayRecord({ key, properties: { ai_score: 5 } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      // The regression this guards: upsertRowSql omitted the manifest's
      // primaryKeyField from its INSERT column list, so inbound-created rows
      // had a NULL email and could never be keyed on the way back out.
      const rows = await pool.query(
        "select email, record_key from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0].email, key, "the primary-key column must be populated on insert");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("a second consecutive run fetches nothing new - the watermark really is incremental", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx } = await setupIntegration();

    const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
    // First run drains whatever is outstanding and advances the watermark.
    await crmopsSyncIn.run({ limit: 500 }, ctx);
    // Nothing is seeded in between, so a correctly incremental second run must
    // find nothing at all. If the watermark were ignored (or never read), this
    // would re-fetch the whole table and report a non-zero count - which is
    // exactly the failure mode no other assertion in this file can detect.
    const second = await crmopsSyncIn.run({ limit: 500 }, ctx);

    assert.equal(second.ok, true, `sync-in failed: ${second.summary}`);
    assert.equal(
      Number((second.metrics as any)?.written ?? -1),
      0,
      `a second consecutive run must write nothing; metrics: ${JSON.stringify(second.metrics)}`,
    );
  });
});
