import { mapCrmProperties, type CollectionManifest } from "../core/lib/crm-field-map.js";
import type { CrmId } from "../core/operations/types.js";

// -----------------------------------------------------------------------------
// crm-import — sync-in for backends without Personize-managed datasources.
//
// Hosted orgs use `crm.sync-core`, where Personize owns the connector, the
// mapping and the schedule. Personize Private has no connectors, so sync-in there
// is: page the CRM through the same `crmPassthrough` seam the rest of the engine
// uses, map native fields to Personize systemNames with the SAME manifest
// crmFields hosted sync uses, and hand the rows to the gateway's bulk import.
//
// Identity: one key per entity type, never mixed — contacts by email, companies
// by domain. The gateway keys records deterministically per identity kind, so a
// record saved under one key is not found under another.
// -----------------------------------------------------------------------------

export interface ImportRow {
  [key: string]: unknown;
}

/** Human-facing CRM label stored on every imported record. */
const CRM_LABEL: Record<string, string> = {
  hubspot: "HubSpot",
  salesforce: "Salesforce",
};

/** The single identity property for each entity type. */
export const IDENTITY_PROPERTY: Record<"contact" | "company", string> = {
  contact: "email",
  company: "domain",
};

/**
 * Reduce a company identifier to a bare root domain.
 *
 * HubSpot stores a bare `domain`; Salesforce stores an Account `Website`, which
 * is a full URL. Both must normalize to the same key or the same company lands
 * twice under two identities the gateway will never reconcile.
 */
export function normalizeDomain(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const withoutScheme = value.trim().replace(/^[a-z]+:\/\//i, "");
  const host = withoutScheme.split("/")[0].split("?")[0].replace(/^www\./i, "");
  return host.toLowerCase() || undefined;
}

/**
 * Turn a page of native CRM records into rows for import.
 *
 * Records without an identity value are dropped: importing them would mint a
 * record no later sync, score, or write-back could ever address again.
 */
export function toImportRows(
  manifest: CollectionManifest,
  results: { id: string; properties: Record<string, unknown> }[],
  opts: { crm: CrmId; entityType: "contact" | "company"; extra?: Record<string, unknown> },
): ImportRow[] {
  const identity = IDENTITY_PROPERTY[opts.entityType];
  const rows: ImportRow[] = [];

  for (const result of results) {
    const mapped = mapCrmProperties(manifest, result.properties ?? {}, opts.crm);

    if (opts.entityType === "company") {
      const domain = normalizeDomain(mapped[identity]);
      if (domain) mapped[identity] = domain;
      else delete mapped[identity];
    }

    if (!mapped[identity]) continue;

    rows.push({
      ...mapped,
      ...(opts.extra ?? {}),
      crm_record_id: result.id,
      crm_source: CRM_LABEL[opts.crm] ?? opts.crm,
    });
  }

  return rows;
}

// ---- Salesforce (SOQL) ------------------------------------------------------

interface SalesforceQueryPage {
  records?: Record<string, unknown>[];
  done?: boolean;
  nextRecordsUrl?: string;
}

/** Build the SOQL for a sync-in pull. `Id` is always selected — it is the write-back key. */
export function buildSoql(object: string, fields: string[], maxRecords?: number): string {
  const selected = ["Id", ...fields.filter((f) => f.toLowerCase() !== "id")];
  const limit = maxRecords != null ? ` LIMIT ${maxRecords}` : "";
  return `SELECT ${selected.join(", ")} FROM ${object}${limit}`;
}

/**
 * Page a Salesforce object via SOQL.
 *
 * Salesforce paginates with an opaque `nextRecordsUrl` rather than a cursor
 * parameter, so the caller supplies both a `query` and a `queryMore` — the same
 * transport underneath, a different path.
 */
export async function pullSalesforceRecords(
  opts: { object: string; fields: string[]; maxRecords?: number },
  deps: { query: (soql: string) => Promise<SalesforceQueryPage>; queryMore: (nextUrl: string) => Promise<SalesforceQueryPage> },
): Promise<{ id: string; properties: Record<string, unknown> }[]> {
  const collected: { id: string; properties: Record<string, unknown> }[] = [];
  let page = await deps.query(buildSoql(opts.object, opts.fields, opts.maxRecords));

  for (;;) {
    for (const record of page?.records ?? []) {
      // `attributes` is Salesforce's envelope (type + url), not customer data.
      const { attributes: _attributes, ...fields } = record as Record<string, unknown>;
      collected.push({ id: String(record.Id ?? ""), properties: fields });
      if (opts.maxRecords != null && collected.length >= opts.maxRecords) return collected;
    }

    if (page?.done !== false || !page?.nextRecordsUrl) return collected;
    page = await deps.queryMore(page.nextRecordsUrl);
  }
}

/**
 * Split each row into the identity the persistence layer matches on plus the
 * property bag. Contacts go in by email and companies by website/domain — the two
 * identity kinds are never mixed for the same entity type.
 */
export function toSaveRecords(
  rows: ImportRow[],
  entityType: "contact" | "company",
): { email?: string; websiteUrl?: string; properties: Record<string, unknown> }[] {
  return rows.map((row) => {
    const identityValue = row[IDENTITY_PROPERTY[entityType]] as string;
    return {
      ...(entityType === "contact" ? { email: identityValue } : { websiteUrl: identityValue }),
      properties: row,
    };
  });
}

/**
 * Page a CRM object list through the injected request function.
 *
 * The caller supplies `request` (normally a `crmPassthrough` GET), which is what
 * makes this work identically on hosted and private: the transport is chosen one
 * layer down, and this loop only knows about cursors and caps.
 */
export async function pullCrmRecords(
  opts: {
    crm: CrmId;
    objectPath: string;
    fields: string[];
    maxRecords?: number;
    pageSize?: number;
  },
  deps: { request: (query: Record<string, string | number | string[]>) => Promise<unknown> },
): Promise<{ id: string; properties: Record<string, unknown> }[]> {
  const pageSize = opts.pageSize ?? 100;
  const collected: { id: string; properties: Record<string, unknown> }[] = [];
  let after: string | undefined;

  do {
    const page = (await deps.request({
      limit: pageSize,
      properties: opts.fields,
      ...(after ? { after } : {}),
    })) as {
      results?: { id: string; properties?: Record<string, unknown> }[];
      paging?: { next?: { after?: string } };
    };

    for (const result of page?.results ?? []) {
      collected.push({ id: result.id, properties: result.properties ?? {} });
      if (opts.maxRecords != null && collected.length >= opts.maxRecords) return collected;
    }

    after = page?.paging?.next?.after;
  } while (after);

  return collected;
}
