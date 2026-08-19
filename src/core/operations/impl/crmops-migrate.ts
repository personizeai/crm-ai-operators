import { logger } from "../../lib/logger.js";
import { client, PERSONIZE_MODE } from "../../config.js";
import { migrateInterchange } from "../../../adapters/crmops/migrate.js";
import { checkGatewayVersion } from "../../../adapters/crmops/preflight.js";
import type { OperationEntry } from "../types.js";

export const crmopsMigrate: OperationEntry = {
  name: "crmops.migrate",
  mode: "operation",
  description:
    "Create or update the crmops interchange tables from the interchange-flagged collection manifests. " +
    "Additive only - never drops or renames a column. On the self-hosted gateway, refuses to run against a " +
    "gateway below the version that made property writes model-free (see docs/CRMOPS.md).",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "manual",
  guidelines_required: [],
  run: async (_input, context) => {
    if (!context.dryRun && PERSONIZE_MODE === "private") {
      const versionCheck = await (client as any).version?.();
      if (versionCheck?.success && versionCheck.data?.version) {
        const check = checkGatewayVersion(versionCheck.data.version);
        if (!check.ok) {
          return {
            ok: false, runId: context.runId, operation: "crmops.migrate", dryRun: false, status: "live",
            summary: check.message!, metrics: { gateway_version: versionCheck.data.version },
          };
        }
      } else {
        logger.warn("crmops.migrate: could not read gateway version, proceeding without the preflight check");
      }
    }

    const result = await migrateInterchange(context.dryRun);
    return {
      ok: true, runId: context.runId, operation: "crmops.migrate", dryRun: context.dryRun, status: "live",
      summary: context.dryRun
        ? `[DRY RUN] Would apply ${result.statements} statement(s) across ${result.tables.length} table(s): ${result.tables.join(", ")}.`
        : `Applied ${result.statements} statement(s) across ${result.tables.length} table(s): ${result.tables.join(", ")}.`,
      metrics: { ...result },
    };
  },
};
