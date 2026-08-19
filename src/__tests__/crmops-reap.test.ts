import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { settleJob } from "../core/operations/impl/crmops-reap-batches.js";

const manifest = { slug: "contacts", primaryKeyField: "email", properties: [] } as any;

function deps() {
  const calls = { synced: [] as any[], failed: [] as any[] };
  return {
    calls,
    deps: {
      rowsForJob: async () => [{ id: 1, content_hash: "h1", attempts: 1 }, { id: 2, content_hash: "h2", attempts: 1 }],
      markSynced: async (...a: any[]) => { calls.synced.push(a); },
      markFailed: async (...a: any[]) => { calls.failed.push(a); },
    },
  };
}

describe("crmops batch reaping", () => {
  test("a completed job settles every parked row as synced", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 2, failed: 0 }, d);
    assert.equal(res.settled, 2);
    assert.equal(calls.synced.length, 2);
  });

  test("a job still running leaves rows parked", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "running", total: 2, done: 1, failed: 0 }, d);
    assert.equal(res.pending, 2);
    assert.equal(calls.synced.length, 0);
    assert.equal(calls.failed.length, 0);
  });

  test("a job that reports failures re-queues the rows with the reason", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 0, failed: 2 }, d);
    assert.equal(res.failed, 2);
    assert.match(calls.failed[0][2], /batch job/i);
  });

  test("a partially failed job settles the successes and re-queues the rest", async () => {
    const { deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 1, failed: 1 }, d);
    assert.equal(res.settled + res.failed, 2);
    assert.ok(res.failed >= 1, "a partial failure must not be reported as a clean success");
  });
});
