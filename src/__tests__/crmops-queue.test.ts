import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { claimSql, completeSql, failSql, backoffSeconds, batchPendingSql } from "../adapters/crmops/queue.js";

describe("crmops queue", () => {
  test("claiming is concurrency safe", () => {
    const sql = claimSql("crmops.contacts");
    assert.match(sql, /for update skip locked/i);
    assert.match(sql, /sync_state\s*=\s*'in_progress'/i);
    assert.match(sql, /attempts\s*=\s*attempts\s*\+\s*1/i);
  });

  test("claiming respects the backoff window", () => {
    assert.match(claimSql("crmops.contacts"), /next_attempt_at is null or next_attempt_at <= now\(\)/i);
  });

  test("completion records the hash so an unchanged row is not resent", () => {
    const sql = completeSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'synced'/i);
    assert.match(sql, /content_hash/);
    assert.match(sql, /synced_to_personize_at\s*=\s*now\(\)/i);
  });

  test("completion never wipes an existing personize_record_id with a null", () => {
    // reap-batches settles batched rows with no record id to hand back; a blind
    // `personize_record_id = $2` would erase whatever was already recorded.
    assert.match(completeSql("crmops.contacts"), /personize_record_id\s*=\s*coalesce\(\$2,\s*personize_record_id\)/i);
  });

  test("failure keeps the row queryable and schedules a retry", () => {
    const sql = failSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'failed'/i);
    assert.match(sql, /last_error/);
    assert.match(sql, /next_attempt_at/);
  });

  test("failure clears content_hash so the next pass really re-sends", () => {
    // markBatchQueued writes content_hash at PARK time, before success is known.
    // If a failure left it in place, the next sync-out would recompute the same
    // hash, take the skip-unchanged branch, and mark the row synced with content
    // that never reached Personize.
    assert.match(failSql("crmops.contacts"), /content_hash\s*=\s*null/i);
  });

  test("batched rows park in their own state with the job id", () => {
    const sql = batchPendingSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'batch_pending'/i);
    assert.match(sql, /batch_job_id/);
  });

  test("backoff grows exponentially and is capped", () => {
    assert.equal(backoffSeconds(1), 60);
    assert.equal(backoffSeconds(2), 120);
    assert.equal(backoffSeconds(3), 240);
    assert.equal(backoffSeconds(99), 3600, "cap so a poison row retries hourly, not never");
  });
});
