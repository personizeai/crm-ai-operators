import { createHash } from "node:crypto";
import type { CollectionManifest } from "../../core/lib/crm-field-map.js";
import { STANDARD_COLUMNS, DEDUPED_AGAINST_STANDARD } from "./columns.js";

/**
 * True sync bookkeeping only — never sent to Personize. crm_record_id and
 * crm_source are deliberately excluded: they are standard columns that are ALSO
 * legitimate outbound CRM-sourced properties (crm-writeback.ts reads
 * crm_record_id on the Personize side to know which native CRM record to PATCH),
 * so a manifest declaring them must have their values reach Personize, not be
 * silently dropped as if they were queue-internal state.
 */
const METADATA = new Set(STANDARD_COLUMNS.map((c) => c.name).filter((n) => !DEDUPED_AGAINST_STANDARD.has(n)));

export type Lane = "properties" | "memorize";

/**
 * Which lane a row takes.
 * - properties: model-free /memory/save. Costs nothing, needs no LLM.
 * - memorize: raw `content` extracted through the batch API. Costs tokens.
 * `memorize_mode` lets the customer force either per row; `auto` decides on content.
 */
export function laneFor(row: Record<string, unknown>): Lane {
  const hasContent = typeof row.content === "string" && row.content.trim() !== "";
  const mode = String(row.memorize_mode ?? "auto");
  if (mode === "properties") return "properties";
  if (mode === "memorize") return hasContent ? "memorize" : "properties";
  return hasContent ? "memorize" : "properties";
}

/** Properties Personize owns and may write back — the AI-derived ones. */
export function personizeOwned(manifest: CollectionManifest): string[] {
  return manifest.properties
    .filter((p) => p.source === "inferred" || p.source === "extracted")
    .map((p) => p.systemName);
}

/**
 * Outbound property map: CRM-owned columns only.
 *
 * Personize-owned properties (source inferred/extracted) are deliberately
 * excluded — they are written INTO this table by sync-in, so sending them back
 * out would push a stale local copy over a fresher Personize-side value. "One
 * column, one direction of truth, always" (docs/CRMOPS.md) — previously only
 * enforced inbound by propertiesToRow; now enforced on both sides.
 */
export function rowToProperties(manifest: CollectionManifest, row: Record<string, unknown>): Record<string, unknown> {
  const owned = new Set(personizeOwned(manifest));
  const out: Record<string, unknown> = {};
  for (const p of manifest.properties) {
    if (METADATA.has(p.systemName) || owned.has(p.systemName)) continue;
    const value = row[p.systemName];
    if (value !== undefined && value !== null) out[p.systemName] = value;
  }
  return out;
}

export function propertiesToRow(manifest: CollectionManifest, properties: Record<string, unknown>): Record<string, unknown> {
  const owned = new Set(personizeOwned(manifest));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (owned.has(key) && value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/**
 * Business data only — plus `content`, so edited raw text is re-memorized.
 * Built on rowToProperties, so it covers exactly what sync-out actually sends:
 * a change to a Personize-owned column does not perturb the hash, because that
 * column is never sent outbound and so must not trigger a re-send either.
 */
export function contentHash(manifest: CollectionManifest, row: Record<string, unknown>): string {
  const props = rowToProperties(manifest, row);
  if (typeof row.content === "string") props.__content = row.content;
  const canonical = Object.keys(props)
    .sort()
    .map((k) => k + "=" + JSON.stringify(props[k]))
    .join(" ");
  return createHash("sha256").update(canonical).digest("hex");
}

export function recordKeyOf(manifest: CollectionManifest, row: Record<string, unknown>): string | undefined {
  const raw = row[manifest.primaryKeyField];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed === "" ? undefined : trimmed;
}
