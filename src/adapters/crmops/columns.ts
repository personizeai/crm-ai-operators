import type { CollectionManifest, PropertyType } from "../../core/lib/crm-field-map.js";

export interface ColumnDef { name: string; type: string }

/** Manifest property type -> PG type. `options` gets no CHECK: option sets change. */
export const PG_TYPE: Record<PropertyType, string> = {
  text: "text",
  number: "numeric",
  boolean: "boolean",
  date: "timestamptz",
  options: "text",
  array: "jsonb",
};

/**
 * The contract present on every crmops table.
 *
 * `content` + `memorize_mode` + `batch_job_id` are the memorize lane: a customer
 * lands raw text in `content` and we extract it through the batch API. Rows with
 * no `content` take the model-free properties-only lane instead.
 */
export const STANDARD_COLUMNS: ColumnDef[] = [
  { name: "id", type: "bigserial primary key" },
  { name: "record_key", type: "text not null" },
  { name: "identity_kind", type: "text not null default 'email'" },
  { name: "crm_record_id", type: "text" },
  { name: "crm_source", type: "text" },
  { name: "payload", type: "jsonb not null default '{}'::jsonb" },
  { name: "content", type: "text" },
  { name: "memorize_mode", type: "text not null default 'auto'" },
  { name: "batch_job_id", type: "text" },
  { name: "personize_record_id", type: "text" },
  { name: "origin", type: "text not null default 'external'" },
  { name: "content_hash", type: "text" },
  { name: "sync_state", type: "text not null default 'pending'" },
  { name: "attempts", type: "integer not null default 0" },
  { name: "last_error", type: "text" },
  { name: "next_attempt_at", type: "timestamptz" },
  { name: "updated_at", type: "timestamptz not null default now()" },
  { name: "synced_to_personize_at", type: "timestamptz" },
  { name: "synced_to_crm_at", type: "timestamptz" },
  { name: "deleted_at", type: "timestamptz" },
];

/**
 * crm_record_id and crm_source are standard columns AND legitimate CRM-sourced
 * manifest properties — contacts.json/companies.json already declare both (source:
 * "crm"), meaning exactly what the standard column means (crm-writeback.ts reads
 * crm_record_id to know which native CRM record to PATCH). A manifest declaring
 * either is deduped against the standard column rather than rejected as a
 * collision or duplicated as a second column with the same name.
 */
export const DEDUPED_AGAINST_STANDARD = new Set(["crm_record_id", "crm_source"]);
const RESERVED = new Set(STANDARD_COLUMNS.map((c) => c.name).filter((n) => !DEDUPED_AGAINST_STANDARD.has(n)));

export function tableName(slug: string): string {
  return `crmops.${slug.replace(/[^a-z0-9_]/gi, "_").toLowerCase()}`;
}

export function propertyColumns(manifest: CollectionManifest): ColumnDef[] {
  return manifest.properties
    .filter((p) => !DEDUPED_AGAINST_STANDARD.has(p.systemName))
    .map((p) => {
      if (RESERVED.has(p.systemName)) {
        throw new Error(
          `Manifest "${manifest.slug}" property "${p.systemName}" is a reserved crmops column. Rename it.`,
        );
      }
      return { name: p.systemName, type: PG_TYPE[p.type] ?? "text" };
    });
}
