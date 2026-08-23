import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey, cleanupTestRows } from "./helpers.js";

describe("crmops.reap-batches (live)", () => {
  after(async () => {
    await cleanupTestRows(["reap"]);
    await closePool();
  });

  test("a failed batch job clears content_hash so the row is never mistaken for synced", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();

    const key = uniqueKey("reap");
    // A non-empty `content` routes this row to the async memorize lane.
    await pool.query(
      "insert into crmops.contacts (record_key, email, first_name, content, origin, sync_state) values ($1, $1, 'Batch', $2, 'crm', 'pending')",
      [key, "This contact asked about pricing and onboarding timelines."],
    );

    const { crmopsSyncOut } = await import("../../core/operations/impl/crmops-sync-out.js");
    const out = await crmopsSyncOut.run({ limit: 50 }, ctx);
    assert.equal(out.ok, true, `sync-out failed: ${out.summary}`);

    const parked = await pool.query(
      "select sync_state, batch_job_id, content_hash from crmops.contacts where record_key = $1",
      [key],
    );
    assert.equal(parked.rows[0].sync_state, "batch_pending", "a content row must be parked on the batch lane");
    assert.ok(parked.rows[0].batch_job_id, "a parked row must carry the batch job id");
    assert.ok(parked.rows[0].content_hash, "a parked row carries the hash it was parked with - this is what C4 must clear");

    // Let the gateway settle the job. With no LLM key it fails fast, which is
    // precisely the "job reported failures" path reap must handle.
    const jobId = parked.rows[0].batch_job_id;
    let status: any = {};
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${env.gatewayUrl}/memory/jobs/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${env.gatewayKey}` },
      });
      if (r.ok) {
        status = await r.json();
        if (["done", "completed", "completed_with_errors", "failed"].includes(String(status.status))) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.ok(
      ["done", "completed", "completed_with_errors", "failed"].includes(String(status.status)),
      `batch job never reached a terminal state; last status: ${JSON.stringify(status)}`,
    );
    assert.ok(Number(status.failed ?? 0) >= 1, `expected the job to report a failure with no LLM key; got ${JSON.stringify(status)}`);

    const { crmopsReapBatches } = await import("../../core/operations/impl/crmops-reap-batches.js");
    const reaped = await crmopsReapBatches.run({}, ctx);
    // crmops-reap-batches.ts returns `ok: failed === 0` - `ok` reports whether any
    // row was re-queued, not whether reap ran successfully. This test deliberately
    // provokes a job failure (no LLM key), so ok=false here is the correct,
    // by-design outcome, not a bug. Assert on the metrics that actually describe
    // what reap did instead of a summary flag reap was never meant to hold true here.
    assert.equal(
      Number((reaped.metrics as any)?.failed ?? -1),
      1,
      `reap should report the one batch job failure it just settled; summary: ${reaped.summary}, metrics: ${JSON.stringify(reaped.metrics)}`,
    );

    const settled = await pool.query(
      "select sync_state, content_hash, last_error from crmops.contacts where record_key = $1",
      [key],
    );
    assert.equal(settled.rows[0].sync_state, "failed", "a row whose batch job failed must be marked failed, not synced");
    // THE C4 REGRESSION: if content_hash survives, the next sync-out computes the
    // same hash, takes the "nothing changed" branch, and marks this row synced -
    // recording a write that never happened.
    assert.equal(settled.rows[0].content_hash, null, "a failed row must have its content_hash cleared");
    assert.ok(settled.rows[0].last_error, "a failed row must record why it failed");
  });
});
