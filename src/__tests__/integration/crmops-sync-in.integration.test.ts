import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, seedGatewayRecord, closePool, uniqueKey } from "./helpers.js";

describe("crmops.sync-in (live)", () => {
  after(async () => {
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
});
