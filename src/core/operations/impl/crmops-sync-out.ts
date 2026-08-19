import { logger } from "../../lib/logger.js";
import { client } from "../../config.js";
import { loadInterchangeManifests } from "../../../adapters/crmops/registry.js";
import { claimBatch, markSynced, markFailed, markBatchQueued } from "../../../adapters/crmops/queue.js";
import { rowToProperties, contentHash, recordKeyOf, laneFor } from "../../../adapters/crmops/rows.js";
import { crmopsConfigured } from "../../../adapters/crmops/pool.js";
import { setProperties } from "../../lib/persist.js";
import type { CollectionManifest } from "../../lib/crm-field-map.js";
import type { OperationEntry } from "../types.js";

export interface SyncOutResult { written: number; skipped: number; failed: number; batched: number }

export interface SyncOutDeps {
  saveProperties: (p: { recordKey: string; entityType: string; properties: Record<string, unknown> }) => Promise<{ recordId?: string }>;
  saveBulk: (items: Array<Record<string, unknown>>) => Promise<{ jobId: string; accepted: number }>;
  markSynced: (m: CollectionManifest, id: number, recordId: string | undefined, hash: string) => Promise<void>;
  markFailed: (m: CollectionManifest, id: number, error: string, attempts: number) => Promise<void>;
  markBatchQueued: (m: CollectionManifest, ids: number[], jobId: string, hash: string) => Promise<void>;
}

function entityTypeOf(manifest: CollectionManifest): string {
  return manifest.crmSync?.entityType ?? manifest.slug.replace(/s$/, "");
}

/**
 * Map a crmops row's identity to the field the gateway/persist.ts expects.
 * contacts key on email; companies key on websiteUrl (matching every other
 * operation in this repo — see act-notify-rep-handoff.ts, generate-meeting-
 * brief.ts, etc., which all resolve companies by websiteUrl, never email).
 * deals/products/engagements need the gateway's customKeyName/customKeyValue
 * identity, which neither persist.ts's WriteTarget nor the gateway shim's
 * memory.upsert support today — NOT fixed here; see docs/CRMOPS.md known
 * limitation #1, which describes the remaining scope precisely (extending
 * persist.ts + gateway-client.ts, a separate feature).
 */
export function identityFieldFor(entityType: string): "email" | "websiteUrl" {
  return entityType === "company" ? "websiteUrl" : "email";
}

/**
 * Write one claimed batch. Dependency-injected so lane selection, skip-unchanged,
 * per-row isolation and bulk failure handling are testable with no database and
 * no gateway.
 */
export async function syncOutBatch(
  manifest: CollectionManifest,
  rows: Record<string, unknown>[],
  deps: SyncOutDeps,
): Promise<SyncOutResult> {
  const result: SyncOutResult = { written: 0, skipped: 0, failed: 0, batched: 0 };
  const entityType = entityTypeOf(manifest);
  const memorize: Array<{ id: number; hash: string; attempts: number; item: Record<string, unknown> }> = [];

  for (const row of rows) {
    const id = Number(row.id);
    const attempts = Number(row.attempts ?? 1);
    const hash = contentHash(manifest, row);

    if (hash === row.content_hash) {
      // Nothing changed since the last successful write. This is what stops the
      // two-way loop from spinning, and what keeps token spend at zero.
      await deps.markSynced(manifest, id, row.personize_record_id as string | undefined, hash);
      result.skipped++;
      continue;
    }

    const recordKey = recordKeyOf(manifest, row);
    if (!recordKey) {
      await deps.markFailed(manifest, id, `row has no value for primary key "${manifest.primaryKeyField}", so no record_key can be derived`, attempts);
      result.failed++;
      continue;
    }

    if (laneFor(row) === "memorize") {
      memorize.push({
        id,
        hash,
        attempts,
        item: {
          entityType,
          [identityFieldFor(entityType)]: recordKey,
          content: row.content,
          properties: rowToProperties(manifest, row),
        },
      });
      continue;
    }

    try {
      const saved = await deps.saveProperties({ recordKey, entityType, properties: rowToProperties(manifest, row) });
      await deps.markSynced(manifest, id, saved.recordId, hash);
      result.written++;
    } catch (error) {
      await deps.markFailed(manifest, id, error instanceof Error ? error.message : String(error), attempts);
      result.failed++;
    }
  }

  if (memorize.length > 0) {
    try {
      const { jobId } = await deps.saveBulk(memorize.map((m) => m.item));
      for (const m of memorize) await deps.markBatchQueued(manifest, [m.id], jobId, m.hash);
      result.batched += memorize.length;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const m of memorize) {
        await deps.markFailed(manifest, m.id, `bulk memorize failed: ${message}`, m.attempts);
        result.failed++;
      }
    }
  }

  return result;
}

export const crmopsSyncOut: OperationEntry = {
  name: "crmops.sync-out",
  mode: "operation",
  description:
    "Push pending rows from the crmops interchange tables into Personize. Rows without `content` take the " +
    "model-free properties path (no tokens); rows with `content` are sent as one batched /memory/save/bulk " +
    "request for maximum cost saving and parked until the job completes. Claims with FOR UPDATE SKIP LOCKED, " +
    "skips unchanged rows by content hash, retries with capped backoff. Requires gateway >= 0.6.14.",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "on-trigger",
  guidelines_required: [],
  run: async (input, context) => {
    const batchSize = Number((input as { batch_size?: number } | undefined)?.batch_size ?? process.env.CRMOPS_BATCH_SIZE ?? 200);
    const manifests = await loadInterchangeManifests();

    if (context.dryRun) {
      return {
        ok: true, runId: context.runId, operation: "crmops.sync-out", dryRun: true, status: "live",
        summary: `[DRY RUN] Would claim up to ${batchSize} pending row(s) from ${manifests.length} interchange table(s): ${manifests.map((m) => m.slug).join(", ")}.`,
        metrics: { dry_run: true, tables: manifests.map((m) => m.slug), batch_size: batchSize },
      };
    }

    if (!crmopsConfigured()) {
      return {
        ok: false, runId: context.runId, operation: "crmops.sync-out", dryRun: false, status: "live",
        summary: "CRMOPS_DATABASE_URL is not set - nothing to sync. See docs/CRMOPS.md.",
        metrics: { error: "CRMOPS_DATABASE_URL not set" },
      };
    }

    const totals: SyncOutResult = { written: 0, skipped: 0, failed: 0, batched: 0 };
    const perTable: Record<string, SyncOutResult> = {};

    for (const manifest of manifests) {
      const rows = await claimBatch(manifest, batchSize);
      if (rows.length === 0) continue;
      const res = await syncOutBatch(manifest, rows, {
        saveProperties: async ({ recordKey, entityType, properties }) => {
          // setProperties fails SOFT (returns false, logs) — it never throws. Without
          // this check a genuinely failed write would take syncOutBatch's success path
          // and the row would be marked `synced` with a hash matching its content,
          // making it invisible to the skip-unchanged check forever.
          const ok = await setProperties({ type: entityType, [identityFieldFor(entityType)]: recordKey }, properties);
          if (!ok) throw new Error(`setProperties failed for ${entityType} ${recordKey} (see gateway/persist log for detail)`);
          return { recordId: undefined };
        },
        saveBulk: async (items) => {
          // batch:true is the per-request cost-saving flag; the gateway answers 202 with a jobId.
          const resp = await (client as any).memory.saveBulk({ items, batch: true });
          return { jobId: resp?.jobId ?? "unknown", accepted: resp?.accepted ?? items.length };
        },
        markSynced, markFailed, markBatchQueued,
      });
      perTable[manifest.slug] = res;
      totals.written += res.written; totals.skipped += res.skipped;
      totals.failed += res.failed; totals.batched += res.batched;
      logger.info("crmops.sync-out table done", { table: manifest.slug, ...res });
    }

    return {
      ok: totals.failed === 0,
      runId: context.runId, operation: "crmops.sync-out", dryRun: false, status: "live",
      summary: `Wrote ${totals.written} properties-only, queued ${totals.batched} for batch memorize, skipped ${totals.skipped} unchanged, failed ${totals.failed}.`,
      metrics: { ...totals, per_table: perTable },
    };
  },
};
