import { logger } from "../../lib/logger.js";
import { client } from "../../config.js";
import { loadInterchangeManifests } from "../../../adapters/crmops/registry.js";
import { markSynced, markFailed } from "../../../adapters/crmops/queue.js";
import { tableName } from "../../../adapters/crmops/columns.js";
import { crmopsPool, crmopsConfigured } from "../../../adapters/crmops/pool.js";
import type { CollectionManifest } from "../../lib/crm-field-map.js";
import type { OperationEntry } from "../types.js";

export interface JobStatus { status?: string; total?: number; done?: number; failed?: number }

export interface ReapDeps {
  rowsForJob: (m: CollectionManifest, jobId: string) => Promise<Array<{ id: number; content_hash: string; attempts: number }>>;
  markSynced: (m: CollectionManifest, id: number, recordId: string | undefined, hash: string) => Promise<void>;
  markFailed: (m: CollectionManifest, id: number, error: string, attempts: number) => Promise<void>;
}

const TERMINAL = new Set(["done", "completed", "completed_with_errors", "failed"]);

export async function settleJob(
  manifest: CollectionManifest,
  jobId: string,
  status: JobStatus,
  deps: ReapDeps,
): Promise<{ settled: number; failed: number; pending: number }> {
  const rows = await deps.rowsForJob(manifest, jobId);
  if (!TERMINAL.has(String(status.status))) return { settled: 0, failed: 0, pending: rows.length };

  const failedCount = Number(status.failed ?? 0);
  let settled = 0;
  let failed = 0;

  for (const row of rows) {
    // The job API reports counts, not per-row outcomes, so any reported failure
    // re-queues that many rows rather than reporting a clean success.
    if (failed < failedCount) {
      await deps.markFailed(manifest, row.id, `batch job ${jobId} reported ${failedCount} failed row(s)`, row.attempts);
      failed++;
    } else {
      await deps.markSynced(manifest, row.id, undefined, row.content_hash);
      settled++;
    }
  }
  return { settled, failed, pending: 0 };
}

export const crmopsReapBatches: OperationEntry = {
  name: "crmops.reap-batches",
  mode: "operation",
  description:
    "Poll the async batch jobs that crmops.sync-out queued and settle their parked rows: synced when the job " +
    "completed cleanly, re-queued with the reason when it reported failures. Run it on the same schedule as " +
    "sync-out, just after it.",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "on-trigger",
  guidelines_required: [],
  run: async (_input, context) => {
    const manifests = await loadInterchangeManifests();

    if (context.dryRun) {
      return {
        ok: true, runId: context.runId, operation: "crmops.reap-batches", dryRun: true, status: "live",
        summary: `[DRY RUN] Would poll outstanding batch jobs for ${manifests.map((m) => m.slug).join(", ")}.`,
        metrics: { dry_run: true },
      };
    }
    if (!crmopsConfigured()) {
      return {
        ok: false, runId: context.runId, operation: "crmops.reap-batches", dryRun: false, status: "live",
        summary: "CRMOPS_DATABASE_URL is not set. See docs/CRMOPS.md.", metrics: { error: "CRMOPS_DATABASE_URL not set" },
      };
    }

    let settled = 0, failed = 0, pending = 0;

    for (const manifest of manifests) {
      const jobs = await crmopsPool().query(
        `select distinct batch_job_id from ${tableName(manifest.slug)} where sync_state = 'batch_pending' and batch_job_id is not null`,
      );
      for (const { batch_job_id: jobId } of jobs.rows as Array<{ batch_job_id: string }>) {
        const status = await (client as any).memory.job(jobId).catch(() => ({ status: "unknown" }));
        const res = await settleJob(manifest, jobId, status, {
          rowsForJob: async (m, id) => {
            const r = await crmopsPool().query(
              `select id, content_hash, attempts from ${tableName(m.slug)} where batch_job_id = $1 and sync_state = 'batch_pending'`,
              [id],
            );
            return r.rows;
          },
          markSynced, markFailed,
        });
        settled += res.settled; failed += res.failed; pending += res.pending;
        logger.info("crmops.reap-batches job settled", { table: manifest.slug, jobId, ...res });
      }
    }

    return {
      ok: failed === 0, runId: context.runId, operation: "crmops.reap-batches", dryRun: false, status: "live",
      summary: `Settled ${settled} batched row(s), re-queued ${failed}, ${pending} still running.`,
      metrics: { settled, failed, pending },
    };
  },
};
