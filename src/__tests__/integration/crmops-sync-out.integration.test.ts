import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey, cleanupTestRows } from "./helpers.js";

describe("crmops.sync-out (live)", () => {
  after(async () => {
    await cleanupTestRows(["syncout", "loopstop"]);
    await closePool();
  });

  test("pushes a pending row to the gateway and marks it synced", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("syncout");
      await pool.query(
        // first_name is source:"crm". A Personize-owned property (job_title,
        // ai_score, ...) would be EXCLUDED from the outbound payload by
        // rowToProperties(), so this test would push nothing and fail.
        "insert into crmops.contacts (record_key, email, first_name, origin, sync_state) values ($1, $1, $2, 'crm', 'pending')",
        [key, "HeadOfOps"],
      );

      const { crmopsSyncOut } = await import("../../core/operations/impl/crmops-sync-out.js");
      const res = await crmopsSyncOut.run({ batch_size: 50 }, ctx);
      assert.equal(res.ok, true, `sync-out failed: ${res.summary}`);

      const rows = await pool.query(
        "select sync_state, content_hash from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rows[0].sync_state, "synced");
      assert.ok(rows.rows[0].content_hash, "a synced row must carry the hash it was synced at");

      // And the value must actually be readable back from the gateway.
      const retrieved = await fetch(`${env.gatewayUrl}/memory/retrieve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.gatewayKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: key }),
      });
      assert.equal(retrieved.status, 200);
      const body = await retrieved.text();
      assert.match(body, /HeadOfOps/, "the pushed property must be visible on the gateway");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("a second run skips an unchanged row instead of rewriting it", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("loopstop");
      await pool.query(
        "insert into crmops.contacts (record_key, email, first_name, origin, sync_state) values ($1, $1, 'Analyst', 'crm', 'pending')",
        [key],
      );

      const { crmopsSyncOut } = await import("../../core/operations/impl/crmops-sync-out.js");
      await crmopsSyncOut.run({ batch_size: 50 }, ctx);

      // Re-arm the row without changing its content; the hash must stop it.
      await pool.query("update crmops.contacts set sync_state = 'pending' where record_key = $1", [key]);
      const second = await crmopsSyncOut.run({ batch_size: 50 }, ctx);

      assert.equal(second.ok, true);
      assert.ok(
        Number((second.metrics as any)?.skipped ?? 0) >= 1,
        `an unchanged row must be skipped, not rewritten; metrics: ${JSON.stringify(second.metrics)}`,
      );
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
});
