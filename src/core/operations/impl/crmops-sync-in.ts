import { logger } from "../../lib/logger.js";
import { loadInterchangeManifests } from "../../../adapters/crmops/registry.js";
import { propertiesToRow, recordKeyOf } from "../../../adapters/crmops/rows.js";
import { tableName } from "../../../adapters/crmops/columns.js";
import { crmopsConfigured, withSuppression } from "../../../adapters/crmops/pool.js";
import { readWatermark, writeWatermark } from "../../../adapters/crmops/watermark.js";
import { retrieveRecords } from "../../lib/recall.js";
import type { CollectionManifest } from "../../lib/crm-field-map.js";
import type { OperationEntry } from "../types.js";

export interface SyncInResult { written: number; skipped: number }
export interface SyncInDeps { upsert: (recordKey: string, values: Record<string, unknown>) => Promise<void> }

/** Upsert restricted to Personize-owned columns; CRM-owned data is never in the SET list. */
export function upsertRowSql(manifest: CollectionManifest, columns: string[]): string {
  const table = tableName(manifest.slug);
  const cols = ["record_key", "origin", ...columns];
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
  const updates = columns.map((c) => `${c} = excluded.${c}`).join(", ");
  return `insert into ${table} (${cols.join(", ")}) values (${placeholders})
on conflict (record_key) do update set ${updates}, origin = 'personize', synced_to_personize_at = now()`;
}

export async function syncInBatch(
  manifest: CollectionManifest,
  records: Array<Record<string, unknown> & { properties?: Record<string, unknown> }>,
  deps: SyncInDeps,
): Promise<SyncInResult> {
  const result: SyncInResult = { written: 0, skipped: 0 };
  for (const record of records) {
    const properties = (record.properties ?? {}) as Record<string, unknown>;
    const recordKey = recordKeyOf(manifest, record) ?? recordKeyOf(manifest, properties);
    const values = propertiesToRow(manifest, properties);
    if (!recordKey || Object.keys(values).length === 0) {
      result.skipped++;
      continue;
    }
    await deps.upsert(recordKey, values);
    result.written++;
  }
  return result;
}

export const crmopsSyncIn: OperationEntry = {
  name: "crmops.sync-in",
  mode: "operation",
  description:
    "Pull AI-derived properties from Personize back into the crmops interchange tables, incrementally by an " +
    "updated_at watermark. Only properties Personize owns (source inferred/extracted) are written, so CRM-owned " +
    "columns are never overwritten. Requires CRMOPS_DATABASE_URL.",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "on-trigger",
  guidelines_required: [],
  run: async (input, context) => {
    const limit = Number((input as { limit?: number } | undefined)?.limit ?? 500);
    const manifests = await loadInterchangeManifests();

    if (context.dryRun) {
      return {
        ok: true, runId: context.runId, operation: "crmops.sync-in", dryRun: true, status: "live",
        summary: `[DRY RUN] Would pull up to ${limit} updated record(s) per table into ${manifests.map((m) => m.slug).join(", ")}.`,
        metrics: { dry_run: true, tables: manifests.map((m) => m.slug), limit },
      };
    }
    if (!crmopsConfigured()) {
      return {
        ok: false, runId: context.runId, operation: "crmops.sync-in", dryRun: false, status: "live",
        summary: "CRMOPS_DATABASE_URL is not set. See docs/CRMOPS.md.", metrics: { error: "CRMOPS_DATABASE_URL not set" },
      };
    }

    const totals: SyncInResult = { written: 0, skipped: 0 };
    const perTable: Record<string, SyncInResult> = {};

    for (const manifest of manifests) {
      const entityType = manifest.crmSync?.entityType ?? manifest.slug.replace(/s$/, "");
      const since = await readWatermark(manifest.slug, "in");
      const conditions = since ? [{ propertyName: "_updated_at", operator: "greater_than", value: since }] : [];
      const records = (await retrieveRecords({ type: entityType, conditions, logic: "AND", limit })) as Array<Record<string, unknown>>;

      const res = await syncInBatch(manifest, records, {
        upsert: async (recordKey, values) => {
          await withSuppression(async (client) => {
            const columns = Object.keys(values);
            await client.query(upsertRowSql(manifest, columns), [recordKey, "personize", ...columns.map((c) => values[c])]);
          });
        },
      });

      perTable[manifest.slug] = res;
      totals.written += res.written;
      totals.skipped += res.skipped;
      await writeWatermark(manifest.slug, "in", new Date().toISOString());
      logger.info("crmops.sync-in table done", { table: manifest.slug, ...res });
    }

    return {
      ok: true, runId: context.runId, operation: "crmops.sync-in", dryRun: false, status: "live",
      summary: `Pulled ${totals.written} record(s) into the interchange tables, skipped ${totals.skipped}.`,
      metrics: { ...totals, per_table: perTable },
    };
  },
};
