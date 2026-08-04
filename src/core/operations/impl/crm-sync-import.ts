import { logger } from "../../lib/logger.js";
import { saveRecords } from "../../lib/persist.js";
import { crmRequestFields, loadCollectionManifest } from "../../lib/crm-field-map.js";
import { crmPassthrough } from "../../../adapters/passthrough.js";
import {
  IDENTITY_PROPERTY,
  buildSoql,
  pullCrmRecords,
  pullSalesforceRecords,
  toImportRows,
  toSaveRecords,
  type ImportRow,
} from "../../../adapters/crm-import.js";
import { SF_API_VERSION } from "../../../adapters/salesforce/adapter.js";
import type { CrmId, OperationEntry } from "../types.js";

// Sync-in for backends without Personize-managed datasources — i.e. Personize
// Private, which ships without CRM connectors. Hosted orgs should keep using
// crm.sync-core: Personize owns the connector, mapping, scheduling and audit
// there, and this operation deliberately owns none of that.

type SyncEntity = "contact" | "company";

const COLLECTION: Record<SyncEntity, string> = { contact: "contacts", company: "companies" };

const HUBSPOT_OBJECT_PATH: Record<SyncEntity, string> = {
  contact: "/crm/v3/objects/contacts",
  company: "/crm/v3/objects/companies",
};

/**
 * Salesforce splits people across Lead (pre-conversion) and Contact. Both are
 * pulled into the unified `contacts` collection and tagged with `crm_object_type`,
 * which is what routes write-back back to the right sObject.
 */
const SALESFORCE_OBJECTS: Record<SyncEntity, string[]> = {
  contact: ["Contact", "Lead"],
  company: ["Account"],
};

const sfDataPath = (suffix: string) => `/services/data/${SF_API_VERSION}${suffix}`;

/** Accept `objects: ["contact"]`, a single string, or default to both. */
export function resolveEntities(requested: unknown): SyncEntity[] {
  const valid: SyncEntity[] = ["contact", "company"];
  const list = Array.isArray(requested) ? requested : requested ? [requested] : [];
  const picked = list.filter((v): v is SyncEntity => valid.includes(v as SyncEntity));
  return picked.length > 0 ? picked : valid;
}

export const crmSyncImport: OperationEntry = {
  name: "crm.sync-import",
  mode: "operation",
  description:
    "Sync contacts/companies IN from the CRM without Personize-managed datasources — pages the CRM through the " +
    "engine's CRM transport, maps native fields to Personize systemNames using the same manifest crmFields hosted " +
    "sync uses, and writes them as authoritative properties. This is the sync-in path for Personize Private " +
    "(which has no CRM connectors); hosted orgs should use crm.sync-core instead.",
  category: "sync",
  status: "live",
  idempotent: true,
  cost: "low",
  run_mode: "on-decision",
  guidelines_required: ["data-hygiene"],
  run: async (input, context) => {
    const inputObj = (input ?? {}) as { crm?: string; objects?: unknown; max_records?: unknown; maxRecords?: unknown };
    const crm = (inputObj.crm ?? context.crm ?? "hubspot") as CrmId;
    const entities = resolveEntities(inputObj.objects);
    const rawMax = inputObj.max_records ?? inputObj.maxRecords;
    const maxRecords = typeof rawMax === "number" && rawMax > 0 ? rawMax : undefined;

    if (context.dryRun) {
      // No CRM calls: a dry run reports what would be pulled and how records
      // would be keyed, so a misconfigured identity is caught before any traffic.
      const plan: Record<string, unknown> = {};
      for (const entity of entities) {
        const manifest = await loadCollectionManifest(COLLECTION[entity]);
        const fields = crmRequestFields(manifest, crm);
        plan[entity] =
          crm === "salesforce"
            ? {
                fields,
                collection: COLLECTION[entity],
                objects: SALESFORCE_OBJECTS[entity],
                soql: SALESFORCE_OBJECTS[entity].map((object) => buildSoql(object, fields, maxRecords)),
              }
            : { fields, collection: COLLECTION[entity], objects: [HUBSPOT_OBJECT_PATH[entity]] };
      }
      return {
        ok: true,
        runId: context.runId,
        operation: "crm.sync-import",
        dryRun: true,
        status: "live",
        summary:
          `[DRY RUN] Would import ${entities.join(", ")} from ${crm}` +
          `${maxRecords ? ` (max ${maxRecords} each)` : ""} keyed by ` +
          entities.map((e) => `${e}:${IDENTITY_PROPERTY[e]}`).join(", "),
        metrics: {
          dry_run: true,
          crm,
          objects: entities,
          max_records: maxRecords,
          identity: Object.fromEntries(entities.map((e) => [e, IDENTITY_PROPERTY[e]])),
          plan,
        },
      };
    }

    const perEntity: Record<string, { pulled: number; imported: number; skipped: number }> = {};
    let totalImported = 0;

    for (const entity of entities) {
      const manifest = await loadCollectionManifest(COLLECTION[entity]);
      const fields = crmRequestFields(manifest, crm);
      const rows: ImportRow[] = [];
      let pulled = 0;

      if (crm === "salesforce") {
        for (const object of SALESFORCE_OBJECTS[entity]) {
          const records = await pullSalesforceRecords(
            { object, fields, maxRecords },
            {
              query: async (soql) =>
                (
                  await crmPassthrough<Record<string, unknown>>({
                    crm,
                    method: "GET",
                    path: sfDataPath("/query"),
                    query: { q: soql },
                  })
                ).body,
              // nextRecordsUrl is already a full `/services/data/...` path.
              queryMore: async (nextUrl) =>
                (await crmPassthrough<Record<string, unknown>>({ crm, method: "GET", path: nextUrl })).body,
            },
          );

          pulled += records.length;
          rows.push(
            ...toImportRows(manifest, records, {
              crm,
              entityType: entity,
              extra: entity === "contact" ? { crm_object_type: object } : undefined,
            }),
          );
        }
      } else {
        const records = await pullCrmRecords(
          { crm, objectPath: HUBSPOT_OBJECT_PATH[entity], fields, maxRecords },
          {
            request: async (query) => {
              const res = await crmPassthrough<unknown>({
                crm,
                method: "GET",
                path: HUBSPOT_OBJECT_PATH[entity],
                query,
              });
              return res.body;
            },
          },
        );

        pulled = records.length;
        rows.push(...toImportRows(manifest, records, { crm, entityType: entity }));
      }

      const imported = await saveRecords(entity, COLLECTION[entity], toSaveRecords(rows, entity));

      perEntity[entity] = { pulled, imported, skipped: pulled - rows.length };
      totalImported += imported;

      logger.info("crm.sync-import: entity imported", {
        crm,
        entity,
        pulled,
        imported,
        skipped: pulled - rows.length,
      });
    }

    const skippedTotal = Object.values(perEntity).reduce((sum, e) => sum + e.skipped, 0);

    return {
      ok: true,
      runId: context.runId,
      operation: "crm.sync-import",
      dryRun: false,
      status: "live",
      summary:
        `Imported ${totalImported} record(s) from ${crm} (${entities.join(", ")})` +
        (skippedTotal > 0 ? `; skipped ${skippedTotal} with no identity value.` : "."),
      metrics: { crm, objects: entities, imported: totalImported, skipped: skippedTotal, per_entity: perEntity },
    };
  },
};
