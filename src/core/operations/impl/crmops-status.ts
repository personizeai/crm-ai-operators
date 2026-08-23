import { loadInterchangeManifests } from "../../../adapters/crmops/registry.js";
import { queueDepth } from "../../../adapters/crmops/queue.js";
import { readWatermark } from "../../../adapters/crmops/watermark.js";
import { crmopsConfigured, crmopsPool } from "../../../adapters/crmops/pool.js";
import type { OperationEntry } from "../types.js";

export const crmopsStatus: OperationEntry = {
  name: "crmops.status",
  mode: "operation",
  description:
    "Report the crmops interchange tables' health: rows per sync_state per table, each table's sync-in " +
    "watermark, and the count of unprocessed row events. Read-only.",
  category: "report",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "manual",
  guidelines_required: [],
  run: async (_input, context) => {
    if (!crmopsConfigured()) {
      return {
        ok: false, runId: context.runId, operation: "crmops.status", dryRun: context.dryRun, status: "live",
        summary: "CRMOPS_DATABASE_URL is not set. See docs/CRMOPS.md.", metrics: { error: "CRMOPS_DATABASE_URL not set" },
      };
    }

    const manifests = await loadInterchangeManifests();
    const perTable: Record<string, { queue: Record<string, number>; watermark_in: string | undefined }> = {};
    for (const manifest of manifests) {
      perTable[manifest.slug] = {
        queue: await queueDepth(manifest),
        watermark_in: await readWatermark(manifest.slug, "in"),
      };
    }

    const pendingEvents = await crmopsPool().query(
      "select count(*)::int as n from crmops.row_events where processed_at is null",
    );

    return {
      ok: true, runId: context.runId, operation: "crmops.status", dryRun: context.dryRun, status: "live",
      summary: `${manifests.length} interchange table(s); ${pendingEvents.rows[0]?.n ?? 0} unprocessed row event(s).`,
      metrics: { tables: perTable, pending_row_events: pendingEvents.rows[0]?.n ?? 0 },
    };
  },
};
