import { logger } from "../../lib/logger.js";
import { loadInterchangeManifests } from "../../../adapters/crmops/registry.js";
import { propertiesToRow, recordKeyOf } from "../../../adapters/crmops/rows.js";
import { tableName } from "../../../adapters/crmops/columns.js";
import { crmopsConfigured, withSuppression } from "../../../adapters/crmops/pool.js";
import { readWatermark, writeWatermark } from "../../../adapters/crmops/watermark.js";
import { client } from "../../config.js";
import { unwrapProperties } from "../../lib/recall.js";
import type { CollectionManifest } from "../../lib/crm-field-map.js";
import type { OperationEntry } from "../types.js";

export interface SyncInResult { written: number; skipped: number; failed: number }
export interface SyncInDeps { upsert: (recordKey: string, values: Record<string, unknown>) => Promise<void> }

/**
 * Upsert restricted to Personize-owned columns; CRM-owned data is never in the
 * SET list.
 *
 * `manifest.primaryKeyField` IS in the INSERT column list (bound to the same
 * value as record_key) but deliberately NOT in the ON CONFLICT update set:
 * a brand-new row must not be created with a NULL identity column — sync-out
 * would then claim it, fail `recordKeyOf`, and mark it failed forever — while
 * an existing row's identity must never be overwritten by an inbound sync.
 */
export function upsertRowSql(manifest: CollectionManifest, columns: string[]): string {
  const table = tableName(manifest.slug);
  const cols = ["record_key", "origin", manifest.primaryKeyField, ...columns];
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
  const updates = columns.map((c) => `${c} = excluded.${c}`).join(", ");
  return `insert into ${table} (${cols.join(", ")}) values (${placeholders})
on conflict (record_key) do update set ${updates}, origin = 'personize', synced_to_personize_at = now()`;
}

/** True when the fetch definitely captured everything up to `fetchStartedAt` — safe to advance the watermark. */
export function shouldAdvanceWatermark(recordCount: number, limit: number, fetchFailed: boolean): boolean {
  return !fetchFailed && recordCount < limit;
}

/**
 * Unwrap a raw unified-retrieve record's properties AND alias its crm_keys
 * identity onto them, exactly as recall.ts's flattenRecord does
 * (email -> email, websiteUrl -> domain + website_url).
 *
 * Without the aliasing, a record whose identity value lives only in `crm_keys`
 * — and isn't independently duplicated as a regular manifest property — would
 * never be matched by syncInBatch's recordKeyOf, and would be silently skipped.
 */
export function shapeRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> & { properties: Record<string, unknown> } {
  const properties = unwrapProperties((rec?.properties ?? {}) as Record<string, unknown>);
  const crmKeys = (rec?.crm_keys ?? {}) as Record<string, unknown>;
  if (crmKeys.email != null && properties.email === undefined) properties.email = crmKeys.email;
  if (crmKeys.websiteUrl != null) {
    if (properties.domain === undefined) properties.domain = crmKeys.websiteUrl;
    if (properties.website_url === undefined) properties.website_url = crmKeys.websiteUrl;
  }
  return { ...rec, properties };
}

/**
 * Fetch records updated since `since` (ISO string, or undefined for the first
 * run), shaped as { ...identity fields, properties: {...} } to match what
 * syncInBatch expects. Bypasses retrieveRecords deliberately: that helper
 * flattens properties onto the top level with no nested .properties key,
 * which would make syncInBatch treat every real record as having zero
 * Personize-owned properties and skip it silently. updatedAfter is the SDK's
 * real incremental-fetch mechanism (RetrieveFilters.updatedAfter, epoch ms) —
 * not a filter condition on a property that doesn't exist. The one part of
 * flattenRecord we DO reproduce is its crm_keys identity aliasing — see
 * shapeRecord above.
 */
async function fetchUpdatedRecords(
  entityType: string,
  since: string | undefined,
  limit: number,
): Promise<{
  records: Array<Record<string, unknown> & { properties: Record<string, unknown> }>;
  fetchFailed: boolean;
}> {
  const retrieve = (client as any).retrieve;
  if (typeof retrieve !== "function") return { records: [], fetchFailed: true };
  const filters: Record<string, unknown> = {
    crmFilter: { type: entityType },
    pageSize: limit,
    returnRecords: true,
    countOnly: false,
  };
  if (since) filters.updatedAfter = new Date(since).getTime();
  try {
    const res = await retrieve.call(client, { mode: "filter", filters });
    const rawRecords = (res?.records ?? []) as Record<string, unknown>[];
    return { records: rawRecords.map(shapeRecord), fetchFailed: false };
  } catch (error) {
    logger.warn("crmops.sync-in: fetch failed", {
      entityType,
      error: error instanceof Error ? error.message : String(error),
    });
    return { records: [], fetchFailed: true };
  }
}

export async function syncInBatch(
  manifest: CollectionManifest,
  records: Array<Record<string, unknown> & { properties?: Record<string, unknown> }>,
  deps: SyncInDeps,
): Promise<SyncInResult> {
  const result: SyncInResult = { written: 0, skipped: 0, failed: 0 };
  for (const record of records) {
    const properties = (record.properties ?? {}) as Record<string, unknown>;
    const recordKey = recordKeyOf(manifest, record) ?? recordKeyOf(manifest, properties);
    const values = propertiesToRow(manifest, properties);
    if (!recordKey || Object.keys(values).length === 0) {
      result.skipped++;
      continue;
    }
    // Per-record isolation: one bad value must not abort the pull for every
    // remaining record in this table AND every remaining table.
    try {
      await deps.upsert(recordKey, values);
      result.written++;
    } catch (error) {
      logger.warn("crmops.sync-in: upsert failed for one record, continuing", {
        table: manifest.slug,
        recordKey,
        error: error instanceof Error ? error.message : String(error),
      });
      result.failed++;
    }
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

    const totals: SyncInResult = { written: 0, skipped: 0, failed: 0 };
    const perTable: Record<string, SyncInResult> = {};

    for (const manifest of manifests) {
      const entityType = manifest.crmSync?.entityType ?? manifest.slug.replace(/s$/, "");
      const since = await readWatermark(manifest.slug, "in");
      const fetchStartedAt = new Date().toISOString();
      const { records, fetchFailed } = await fetchUpdatedRecords(entityType, since, limit);

      const res = await syncInBatch(manifest, records, {
        upsert: async (recordKey, values) => {
          await withSuppression(async (client) => {
            const columns = Object.keys(values);
            // Array-typed properties land in jsonb columns. node-postgres would
            // serialize a bound JS array as a Postgres ARRAY literal ({"a","b"}),
            // which is invalid jsonb input — so encode them as JSON explicitly.
            const boundValues = columns.map((c) => {
              const prop = manifest.properties.find((p) => p.systemName === c);
              return prop?.type === "array" ? JSON.stringify(values[c]) : values[c];
            });
            await client.query(upsertRowSql(manifest, columns), [recordKey, "personize", recordKey, ...boundValues]);
          });
        },
      });

      perTable[manifest.slug] = res;
      totals.written += res.written;
      totals.skipped += res.skipped;
      totals.failed += res.failed;

      // Only advance the watermark when we're certain nothing was truncated by the
      // page limit — otherwise the un-fetched overflow would be silently and
      // permanently skipped on every future run (its updated_at is already behind
      // a watermark that jumped past it). Leaving the watermark unchanged means the
      // next run re-covers the same window instead. A failed fetch must never
      // advance the watermark either, regardless of how many records (0) came back —
      // otherwise a transient SDK/network error would silently skip whatever actually
      // changed during that window. The identical reasoning applies to a per-record
      // upsert failure (res.failed > 0): syncInBatch's per-record try/catch keeps a
      // bad record from aborting the whole run, but that record was NOT captured
      // locally, so the watermark must not advance past it either — otherwise its
      // Personize-side update would be silently and permanently skipped, resurfacing
      // only if the record is edited again in Personize.
      if (shouldAdvanceWatermark(records.length, limit, fetchFailed || res.failed > 0)) {
        await writeWatermark(manifest.slug, "in", fetchStartedAt);
      } else if (fetchFailed) {
        logger.warn("crmops.sync-in: fetch failed, watermark not advanced", { table: manifest.slug });
      } else if (res.failed > 0) {
        logger.warn("crmops.sync-in: one or more records failed to upsert, watermark not advanced", {
          table: manifest.slug,
          failed: res.failed,
        });
      } else {
        logger.warn("crmops.sync-in: batch hit the page limit, watermark not advanced", {
          table: manifest.slug,
          limit,
        });
      }
      logger.info("crmops.sync-in table done", { table: manifest.slug, ...res });
    }

    return {
      ok: totals.failed === 0, runId: context.runId, operation: "crmops.sync-in", dryRun: false, status: "live",
      summary: `Pulled ${totals.written} record(s) into the interchange tables, skipped ${totals.skipped}, failed ${totals.failed}.`,
      metrics: { ...totals, per_table: perTable },
    };
  },
};
