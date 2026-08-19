# crmops PG Interchange Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Personize Private customers a plain-SQL interchange layer — real Postgres tables in a `crmops` schema, synced two-way with the gateway, extensible to any entity by dropping in a manifest, with cheap batch memorization and table-event triggers.

**Architecture:** Collection manifests are the single source of schema truth. A generator turns each opted-in manifest into an idempotently-migrated `crmops.<slug>` table with typed columns plus standard sync-metadata columns. Rows move in two lanes: **properties-only** (model-free, per-row `/memory/save`) and **memorize** (rows carrying `content`, batched through `/memory/save/bulk` with `"batch": true` for maximum cost saving). `crmops.sync-in` pulls AI-derived properties back on a watermark. A Postgres trigger emits row events that the existing dispatcher can route to operations and prompts. Loops are prevented by a content hash, an `origin` column, and a suppression GUC.

**Tech Stack:** TypeScript (ESM, `node --test` + `tsx`), `pg` (new dependency), Postgres 14+, Personize Private gateway ≥ 0.6.14.

**Spec:** `docs/superpowers/specs/2026-08-11-crmops-pg-interchange-design.md`

## Global Constraints

- **Gateway ≥ 0.6.14.** Properties-only `/memory/save` is model-free and every identity key kind resolves on save *and* retrieve. Both are load-bearing. Tags `0.6.12`/`0.6.13` are purged from the registry.
- **Never touch gateway-owned tables.** All DDL is confined to the `crmops` schema.
- **DDL is additive only.** `IF NOT EXISTS` everywhere; never DROP, RENAME or ALTER TYPE a column. The single exception is `DROP TRIGGER IF EXISTS` on a trigger we own.
- **Only one new runtime dependency:** `pg`.
- **`DRY_RUN=true` is this repo's default** — every operation must honour `context.dryRun`.
- **Tests needing a live database skip unless `CRMOPS_DATABASE_URL` is set**, matching `gateway-integration.test.ts`. All decision logic must be testable with no database and no gateway.
- Register every new test file in the `test` script in `package.json`.

### Verified gateway facts this plan depends on

Established against live images; do not re-derive:

| Fact | Evidence |
|---|---|
| Properties-only `/memory/save` works, no model needed | 0.6.14, `success:true` on a no-embedding box |
| All key kinds round-trip (email, websiteUrl, phoneNumber, custom) | 0.6.14 matrix, HTTP + MCP |
| `/memory/save/bulk` accepts `content` items and `"batch": true` | returns `{jobId, accepted, deduped}` |
| Content/extraction saves DO need an LLM key | bulk content rows report `failed:1` without one |
| `GET /memory/jobs/:jobId` reports `{status,total,done,failed}` | polled live |

---

### Task 1: Manifest → column model (pure)

**Files:**
- Create: `src/adapters/crmops/columns.ts`
- Test: `src/__tests__/crmops-columns.test.ts`

**Interfaces:**
- Consumes: `CollectionManifest`, `ManifestProperty`, `PropertyType` from `src/core/lib/crm-field-map.js`
- Produces: `interface ColumnDef { name: string; type: string }`, `PG_TYPE: Record<PropertyType, string>`, `STANDARD_COLUMNS: ColumnDef[]`, `DEDUPED_AGAINST_STANDARD: Set<string>` (standard-column names a manifest may legitimately also declare — `crm_record_id`, `crm_source` — Task 5 reuses this so its outbound-property skip list and this module's reserved-column check never drift apart), `propertyColumns(manifest): ColumnDef[]`, `tableName(slug): string`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PG_TYPE, propertyColumns, tableName, STANDARD_COLUMNS } from "../adapters/crmops/columns.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text" },
    { systemName: "ai_score", type: "number" },
    { systemName: "is_customer", type: "boolean" },
    { systemName: "last_seen", type: "date" },
    { systemName: "lifecycle_stage", type: "options" },
    { systemName: "buying_signals", type: "array" },
  ],
} as any;

describe("manifest to column model", () => {
  test("maps every manifest type to a concrete PG type", () => {
    assert.deepEqual(propertyColumns(manifest), [
      { name: "email", type: "text" },
      { name: "ai_score", type: "numeric" },
      { name: "is_customer", type: "boolean" },
      { name: "last_seen", type: "timestamptz" },
      { name: "lifecycle_stage", type: "text" },
      { name: "buying_signals", type: "jsonb" },
    ]);
  });

  test("options carries no CHECK constraint - option sets change", () => {
    assert.equal(PG_TYPE.options, "text");
  });

  test("a slug becomes a schema-qualified, sanitized table name", () => {
    assert.equal(tableName("contacts"), "crmops.contacts");
    assert.equal(tableName("support-tickets"), "crmops.support_tickets");
  });

  test("every table gets the sync + memorize contract", () => {
    const names = STANDARD_COLUMNS.map((c) => c.name);
    for (const required of [
      "record_key", "personize_record_id", "origin", "content_hash", "sync_state",
      "attempts", "next_attempt_at", "updated_at", "payload", "content", "memorize_mode", "batch_job_id",
    ]) {
      assert.ok(names.includes(required), `missing standard column ${required}`);
    }
  });

  test("a manifest property never collides with a standard column", () => {
    const clashing = { slug: "x", primaryKeyField: "id", properties: [{ systemName: "sync_state", type: "text" }] } as any;
    assert.throws(() => propertyColumns(clashing), /reserved/i);
  });

  test("crm_record_id and crm_source are deduped against their standard column, not rejected", () => {
    // contacts.json and companies.json already declare these two as CRM-sourced
    // properties (crm-writeback.ts reads crm_record_id to know which native CRM
    // record to PATCH) — the exact same meaning the standard column carries. A
    // manifest declaring them must not throw, and must not produce a duplicate
    // column definition in the generated CREATE TABLE.
    const manifest = {
      slug: "contacts",
      primaryKeyField: "email",
      properties: [
        { systemName: "email", type: "text" },
        { systemName: "crm_record_id", type: "text" },
        { systemName: "crm_source", type: "text" },
      ],
    } as any;
    assert.deepEqual(propertyColumns(manifest), [{ name: "email", type: "text" }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx/esm --test src/__tests__/crmops-columns.test.ts`
Expected: FAIL — cannot find module `../adapters/crmops/columns.js`.

- [ ] **Step 3: Write minimal implementation**

```typescript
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --import tsx/esm --test src/__tests__/crmops-columns.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/columns.ts src/__tests__/crmops-columns.test.ts
git commit -m "feat(crmops): manifest to PG column model"
```

---

### Task 2: DDL generation, including the event trigger (pure)

**Files:**
- Create: `src/adapters/crmops/ddl.ts`
- Test: `src/__tests__/crmops-ddl.test.ts`

**Interfaces:**
- Consumes: Task 1
- Produces: `createSchemaSql(): string`, `createTableSql(manifest): string`, `addColumnSql(manifest): string[]`, `indexSql(manifest): string[]`, `triggerSql(manifest): string[]`, `eventTableSql(): string`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createSchemaSql, createTableSql, addColumnSql, indexSql, triggerSql, eventTableSql } from "../adapters/crmops/ddl.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [{ systemName: "email", type: "text" }, { systemName: "ai_score", type: "number" }],
} as any;

describe("crmops DDL", () => {
  test("schema creation is idempotent", () => {
    assert.match(createSchemaSql(), /create schema if not exists crmops/i);
  });

  test("table creation is idempotent and includes standard + property columns", () => {
    const sql = createTableSql(manifest);
    assert.match(sql, /create table if not exists crmops\.contacts/i);
    assert.match(sql, /record_key text not null/i);
    assert.match(sql, /ai_score numeric/i);
  });

  test("column adds are idempotent so a manifest edit never destroys data", () => {
    const stmts = addColumnSql(manifest);
    assert.ok(stmts.every((s) => /add column if not exists/i.test(s)));
    assert.ok(stmts.some((s) => /ai_score numeric/i.test(s)));
  });

  test("nothing drops, renames or retypes user data", () => {
    const all = [createSchemaSql(), createTableSql(manifest), ...addColumnSql(manifest), ...indexSql(manifest), ...triggerSql(manifest)].join("\n");
    assert.doesNotMatch(all, /\bdrop\s+(table|column|schema)\b/i);
    assert.doesNotMatch(all, /\brename\b/i);
    assert.doesNotMatch(all, /\balter\s+column\b/i);
  });

  test("record_key is unique so upserts have a conflict target", () => {
    assert.ok(indexSql(manifest).some((s) => /unique index if not exists/i.test(s) && /record_key/.test(s)));
  });

  test("the queue is indexed on the columns the claim query filters", () => {
    assert.ok(indexSql(manifest).some((s) => /sync_state/.test(s) && /next_attempt_at/.test(s)));
  });

  test("the trigger re-enqueues on change but honours the suppression GUC", () => {
    const sql = triggerSql(manifest).join("\n");
    assert.match(sql, /current_setting\('crmops\.suppress', true\)/);
    assert.match(sql, /sync_state = 'pending'/);
  });

  test("the trigger records a row event and NOTIFYs so work can be triggered", () => {
    const sql = triggerSql(manifest).join("\n");
    assert.match(sql, /insert into crmops\.row_events/i);
    assert.match(sql, /pg_notify\('crmops_row_event'/i);
  });

  test("row_events carries what a dispatch route needs to decide", () => {
    const sql = eventTableSql();
    for (const col of ["entity", "record_key", "op", "changed_columns", "processed_at"]) {
      assert.match(sql, new RegExp(col, "i"));
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx/esm --test src/__tests__/crmops-ddl.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
import type { CollectionManifest } from "../../core/lib/crm-field-map.js";
import { STANDARD_COLUMNS, propertyColumns, tableName } from "./columns.js";

export function createSchemaSql(): string {
  return "create schema if not exists crmops";
}

/** Durable row-change log. The dispatcher reads this; NOTIFY only wakes it early. */
export function eventTableSql(): string {
  return `create table if not exists crmops.row_events (
  id bigserial primary key,
  entity text not null,
  record_key text not null,
  op text not null,
  changed_columns text[] not null default '{}',
  occurred_at timestamptz not null default now(),
  processed_at timestamptz
)`;
}

export function createTableSql(manifest: CollectionManifest): string {
  const cols = [...STANDARD_COLUMNS, ...propertyColumns(manifest)]
    .map((c) => `  ${c.name} ${c.type}`)
    .join(",\n");
  return `create table if not exists ${tableName(manifest.slug)} (\n${cols}\n)`;
}

/** Additive only — an existing table gains new manifest properties and loses nothing. */
export function addColumnSql(manifest: CollectionManifest): string[] {
  return [...STANDARD_COLUMNS.slice(1), ...propertyColumns(manifest)].map(
    (c) => `alter table ${tableName(manifest.slug)} add column if not exists ${c.name} ${c.type}`,
  );
}

export function indexSql(manifest: CollectionManifest): string[] {
  const t = tableName(manifest.slug);
  const bare = t.split(".")[1];
  return [
    `create unique index if not exists ${bare}_record_key_uidx on ${t} (record_key)`,
    `create index if not exists ${bare}_queue_idx on ${t} (sync_state, next_attempt_at)`,
    `create index if not exists ${bare}_updated_idx on ${t} (updated_at)`,
    `create index if not exists crmops_row_events_unprocessed_idx on crmops.row_events (processed_at) where processed_at is null`,
  ];
}

/**
 * One trigger does three jobs: stamp updated_at, re-enqueue changed rows for sync,
 * and emit a durable row event (plus a NOTIFY) so table changes can trigger work.
 * All of it is skipped for the syncer's own writes via the suppression GUC.
 */
export function triggerSql(manifest: CollectionManifest): string[] {
  const t = tableName(manifest.slug);
  const bare = t.split(".")[1];
  return [
    `create or replace function crmops.touch_row() returns trigger as $fn$
declare
  changed text[] := '{}';
begin
  new.updated_at := now();
  if coalesce(current_setting('crmops.suppress', true), 'off') = 'on' then
    return new;
  end if;

  new.sync_state := 'pending';
  new.next_attempt_at := null;
  new.attempts := 0;

  if tg_op = 'UPDATE' then
    select array_agg(key) into changed
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o using (key)
    where n.value is distinct from o.value
      and key not in ('updated_at','sync_state','attempts','next_attempt_at','content_hash','synced_to_personize_at','synced_to_crm_at','last_error','batch_job_id');
  end if;

  insert into crmops.row_events (entity, record_key, op, changed_columns)
  values ('${manifest.slug}', new.record_key, lower(tg_op), coalesce(changed, '{}'));

  perform pg_notify('crmops_row_event', json_build_object('entity', '${manifest.slug}', 'record_key', new.record_key, 'op', lower(tg_op))::text);
  return new;
end;
$fn$ language plpgsql`,
    `drop trigger if exists ${bare}_touch on ${t}`,
    `create trigger ${bare}_touch before insert or update on ${t} for each row execute function crmops.touch_row()`,
  ];
}
```

> The `drop trigger if exists` is the one permitted DROP — it targets a trigger we own, never a table, column or schema. If the "nothing drops" test fails on it, narrow the assertion to `drop\s+(table|column|schema)` rather than weakening it.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --import tsx/esm --test src/__tests__/crmops-ddl.test.ts`
Expected: PASS, 9 tests.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/ddl.ts src/__tests__/crmops-ddl.test.ts
git commit -m "feat(crmops): additive DDL with row-event trigger and NOTIFY"
```

---

### Task 3: Interchange opt-in registry + the five business entities

**Files:**
- Create: `src/adapters/crmops/registry.ts`, `manifests/core/collections/{deals,products,engagements}.json`
- Modify: `manifests/core/collections/{contacts,companies}.json` (add `"interchange": true`), `src/core/lib/crm-field-map.ts`
- Test: `src/__tests__/crmops-registry.test.ts`

**Interfaces:**
- Produces: `interchangeSlugs(): Promise<string[]>`, `loadInterchangeManifests(): Promise<CollectionManifest[]>`

Opt-in is explicit so engine-internal collections (`operation-runs`, `orchestrator-config`, `orchestrator-logs`, `webhook-events`, `dispatch-routes`, `monitors`, `alerts`) never get a table by accident. This is also the extensibility seam: a customer drops `manifests/local/collections/tickets.json` with `"interchange": true` and gets `crmops.tickets`.

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { interchangeSlugs, loadInterchangeManifests } from "../adapters/crmops/registry.js";

describe("interchange registry", () => {
  test("the five business entities opt in", async () => {
    const slugs = await interchangeSlugs();
    for (const expected of ["contacts", "companies", "deals", "products", "engagements"]) {
      assert.ok(slugs.includes(expected), expected + " should be an interchange collection");
    }
  });

  test("engine-internal collections never get a table", async () => {
    const slugs = await interchangeSlugs();
    for (const internal of ["operation-runs", "orchestrator-config", "orchestrator-logs", "webhook-events", "dispatch-routes"]) {
      assert.ok(!slugs.includes(internal), internal + " must not be an interchange collection");
    }
  });

  test("every interchange manifest has a primary key that is one of its properties", async () => {
    for (const m of await loadInterchangeManifests()) {
      assert.ok(m.primaryKeyField, m.slug + " has no primaryKeyField");
      assert.ok(m.properties.some((p) => p.systemName === m.primaryKeyField), m.slug + " primaryKeyField is not one of its properties");
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx/esm --test src/__tests__/crmops-registry.test.ts` — FAIL, module not found.

- [ ] **Step 3: Extend interfaces, add manifests, implement the registry**

In `src/core/lib/crm-field-map.ts` add to `ManifestProperty`: `source?: string;` and `writeback?: boolean;`. Add to `CollectionManifest`: `interchange?: boolean;`.

Add `"interchange": true` as a top-level key to `contacts.json` and `companies.json`. **Also add `"crmSync": { "entityType": "contact" }`** to `contacts.json` and **`"crmSync": { "entityType": "company" }`** to `companies.json` if neither already has a `crmSync` block (verified: neither currently does). This is required, not optional — see the note below.

> **Why this line matters:** Tasks 7 and 9 derive the Personize entity type with
> `manifest.crmSync?.entityType ?? manifest.slug.replace(/s$/, "")`. For every
> slug here except one, stripping a trailing `s` happens to produce the right
> word (`"deals"` → `"deal"`). It does **not** work for `"companies"` — the regex
> yields `"companie"`, not `"company"`, which would make every sync-out/sync-in
> for the companies table address a Personize entity type that does not exist.
> Setting `crmSync.entityType` explicitly on all five manifests below makes the
> regex fallback dead code for them (it still protects a future custom entity
> whose slug the customer adds without setting `crmSync`) and is the fix for
> that defect. Do not skip it on any of the five.

`manifests/core/collections/deals.json`:

```json
{
  "name": "Deals",
  "slug": "deals",
  "description": "Sales opportunities mirrored for AI scoring and forecasting.",
  "primaryKeyField": "deal_id",
  "interchange": true,
  "crmSync": { "entityType": "deal" },
  "properties": [
    { "propertyName": "Deal ID", "systemName": "deal_id", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "hs_object_id", "salesforce": "Id" }, "description": "Native CRM deal id." },
    { "propertyName": "Deal Name", "systemName": "deal_name", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "dealname", "salesforce": "Name" }, "description": "Deal name." },
    { "propertyName": "Amount", "systemName": "amount", "type": "number", "source": "crm", "writeback": false, "crmFields": { "hubspot": "amount", "salesforce": "Amount" }, "description": "Deal value." },
    { "propertyName": "Stage", "systemName": "stage", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "dealstage", "salesforce": "StageName" }, "description": "Pipeline stage." },
    { "propertyName": "Close Date", "systemName": "close_date", "type": "date", "source": "crm", "writeback": false, "crmFields": { "hubspot": "closedate", "salesforce": "CloseDate" }, "description": "Expected or actual close date." },
    { "propertyName": "Company Domain", "systemName": "company_domain", "type": "text", "source": "crm", "writeback": false, "description": "Domain of the associated account." },
    { "propertyName": "Win Likelihood", "systemName": "win_likelihood", "type": "number", "source": "inferred", "writeback": true, "description": "0-100 AI estimate of win probability." },
    { "propertyName": "Risk Summary", "systemName": "risk_summary", "type": "text", "source": "inferred", "writeback": true, "description": "Biggest risk to this deal, one sentence." },
    { "propertyName": "Next Best Action", "systemName": "next_best_action", "type": "text", "source": "inferred", "writeback": true, "description": "Recommended next step." }
  ]
}
```

`manifests/core/collections/products.json`:

```json
{
  "name": "Products",
  "slug": "products",
  "description": "Sellable products or SKUs used to ground recommendations and proposals.",
  "primaryKeyField": "product_code",
  "interchange": true,
  "crmSync": { "entityType": "product" },
  "properties": [
    { "propertyName": "Product Code", "systemName": "product_code", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "hs_sku", "salesforce": "ProductCode" }, "description": "SKU or product code." },
    { "propertyName": "Product Name", "systemName": "product_name", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "name", "salesforce": "Name" }, "description": "Product name." },
    { "propertyName": "Price", "systemName": "price", "type": "number", "source": "crm", "writeback": false, "crmFields": { "hubspot": "price", "salesforce": "UnitPrice" }, "description": "List price." },
    { "propertyName": "Category", "systemName": "category", "type": "text", "source": "crm", "writeback": false, "description": "Product category or line." },
    { "propertyName": "Ideal Customer", "systemName": "ideal_customer", "type": "text", "source": "inferred", "writeback": true, "description": "Who this fits best, inferred from won deals." },
    { "propertyName": "Positioning Notes", "systemName": "positioning_notes", "type": "text", "source": "inferred", "writeback": true, "description": "How to position against alternatives." }
  ]
}
```

`manifests/core/collections/engagements.json`:

```json
{
  "name": "Engagements",
  "slug": "engagements",
  "description": "Emails, calls, meetings and notes mirrored for AI analysis.",
  "primaryKeyField": "engagement_id",
  "interchange": true,
  "crmSync": { "entityType": "engagement" },
  "properties": [
    { "propertyName": "Engagement ID", "systemName": "engagement_id", "type": "text", "source": "crm", "writeback": false, "crmFields": { "hubspot": "hs_object_id", "salesforce": "Id" }, "description": "Native CRM engagement id." },
    { "propertyName": "Type", "systemName": "engagement_type", "type": "text", "source": "crm", "writeback": false, "description": "email | call | meeting | note | task." },
    { "propertyName": "Contact Email", "systemName": "contact_email", "type": "text", "source": "crm", "writeback": false, "description": "Email of the person engaged." },
    { "propertyName": "Occurred At", "systemName": "occurred_at", "type": "date", "source": "crm", "writeback": false, "description": "When it happened." },
    { "propertyName": "Direction", "systemName": "direction", "type": "text", "source": "crm", "writeback": false, "description": "inbound | outbound." },
    { "propertyName": "Sentiment", "systemName": "sentiment", "type": "text", "source": "inferred", "writeback": true, "description": "AI-read sentiment." },
    { "propertyName": "Summary", "systemName": "summary", "type": "text", "source": "inferred", "writeback": true, "description": "One-line AI summary." }
  ]
}
```

Engagement bodies go in the standard `content` column, not a manifest property — that is what routes them into the memorize lane.

`src/adapters/crmops/registry.ts`:

```typescript
import { readdir } from "node:fs/promises";
import path from "node:path";
import { loadCollectionManifest, COLLECTION_DIRS, type CollectionManifest } from "../../core/lib/crm-field-map.js";

export async function interchangeSlugs(): Promise<string[]> {
  const slugs = new Set<string>();
  for (const dir of COLLECTION_DIRS) {
    let files: string[] = [];
    try {
      files = await readdir(dir);
    } catch {
      continue; // manifests/local is optional
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const slug = path.basename(file, ".json");
      const manifest = await loadCollectionManifest(slug).catch(() => undefined);
      if (manifest?.interchange) slugs.add(slug);
    }
  }
  return [...slugs].sort();
}

export async function loadInterchangeManifests(): Promise<CollectionManifest[]> {
  const slugs = await interchangeSlugs();
  return Promise.all(slugs.map((slug) => loadCollectionManifest(slug)));
}
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 3 tests.
- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/registry.ts src/__tests__/crmops-registry.test.ts manifests/core/collections/ src/core/lib/crm-field-map.ts
git commit -m "feat(crmops): interchange registry + deals/products/engagements manifests"
```

---

### Task 4: Connection pool + migrate runner

**Files:**
- Create: `src/adapters/crmops/pool.ts`, `src/adapters/crmops/migrate.ts`
- Modify: `package.json`, `.env.example`
- Test: `src/__tests__/crmops-migrate.test.ts`

**Interfaces:**
- Produces: `crmopsConfigured(): boolean`, `crmopsPool(): pg.Pool`, `withSuppression<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T>`, `migrateInterchange(dryRun: boolean): Promise<MigrateResult>` with `interface MigrateResult { tables: string[]; statements: number; dryRun: boolean }`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { migrateInterchange } from "../adapters/crmops/migrate.js";
import { crmopsConfigured } from "../adapters/crmops/pool.js";

describe("crmops migrate", () => {
  test("a dry run plans every interchange table without a database", async () => {
    const result = await migrateInterchange(true);
    assert.equal(result.dryRun, true);
    assert.ok(result.tables.includes("crmops.contacts"));
    assert.ok(result.tables.includes("crmops.deals"));
    assert.ok(result.statements > 0);
  });

  test("running for real with no URL fails with actionable guidance", async (t) => {
    if (crmopsConfigured()) return t.skip("CRMOPS_DATABASE_URL is set");
    await assert.rejects(() => migrateInterchange(false), /CRMOPS_DATABASE_URL/);
  });

  test("applies and is safe to re-run", async (t) => {
    if (!crmopsConfigured()) return t.skip("CRMOPS_DATABASE_URL not set - skipping live migration");
    const first = await migrateInterchange(false);
    const second = await migrateInterchange(false);
    assert.deepEqual(first.tables, second.tables);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, modules not found.

- [ ] **Step 3: Add the dependency and implement**

```bash
npm install pg && npm install --save-dev @types/pg
```

`src/adapters/crmops/pool.ts`:

```typescript
import pg from "pg";
import { logger } from "../../core/lib/logger.js";

const MISSING = "CRMOPS_DATABASE_URL is not set. Point it at the Postgres your Personize Private gateway uses (or a separate instance). See docs/CRMOPS.md.";

let pool: pg.Pool | undefined;

export function crmopsConfigured(): boolean {
  return Boolean(process.env.CRMOPS_DATABASE_URL);
}

export function crmopsPool(): pg.Pool {
  if (!crmopsConfigured()) throw new Error(MISSING);
  if (!pool) {
    // Deliberately small: these batch writes share an instance with pgvector
    // queries and embedding writes and must never starve them.
    pool = new pg.Pool({
      connectionString: process.env.CRMOPS_DATABASE_URL,
      max: Number(process.env.CRMOPS_POOL_MAX ?? 4),
    });
    pool.on("error", (error) => logger.warn("crmops pool error", { error: error.message }));
  }
  return pool;
}

/** Transaction with crmops.suppress set, so the trigger does not re-enqueue or re-event our own writes. */
export async function withSuppression<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await crmopsPool().connect();
  try {
    await client.query("begin");
    await client.query("set local crmops.suppress = 'on'");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
```

`src/adapters/crmops/migrate.ts`:

```typescript
import { logger } from "../../core/lib/logger.js";
import { createSchemaSql, createTableSql, addColumnSql, indexSql, triggerSql, eventTableSql } from "./ddl.js";
import { loadInterchangeManifests } from "./registry.js";
import { tableName } from "./columns.js";
import { crmopsPool, crmopsConfigured } from "./pool.js";

export interface MigrateResult { tables: string[]; statements: number; dryRun: boolean }

export async function migrateInterchange(dryRun: boolean): Promise<MigrateResult> {
  const manifests = await loadInterchangeManifests();
  const statements: string[] = [createSchemaSql(), eventTableSql()];
  const tables: string[] = [];

  for (const manifest of manifests) {
    tables.push(tableName(manifest.slug));
    statements.push(createTableSql(manifest), ...addColumnSql(manifest), ...indexSql(manifest), ...triggerSql(manifest));
  }

  if (dryRun) return { tables, statements: statements.length, dryRun: true };
  if (!crmopsConfigured()) throw new Error("CRMOPS_DATABASE_URL is not set. Cannot migrate crmops tables.");

  const client = await crmopsPool().connect();
  try {
    for (const sql of statements) await client.query(sql);
    logger.info("crmops migrate applied", { tables: tables.length, statements: statements.length });
  } finally {
    client.release();
  }
  return { tables, statements: statements.length, dryRun: false };
}
```

Add to `.env.example`:

```bash
# crmops interchange tables (Personize Private). Usually the same Postgres as the gateway.
CRMOPS_DATABASE_URL=
CRMOPS_POOL_MAX=4
CRMOPS_BATCH_SIZE=200
# auto = memorize rows that have content, properties-only otherwise. Force with properties|memorize.
CRMOPS_DEFAULT_MEMORIZE_MODE=auto
```

- [ ] **Step 4: Run test to verify it passes** — 1 pass, 2 skipped without a database.
- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json .env.example src/adapters/crmops/pool.ts src/adapters/crmops/migrate.ts src/__tests__/crmops-migrate.test.ts
git commit -m "feat(crmops): connection pool and idempotent migrate runner"
```

---

### Task 5: Row mapping, ownership, lane selection, content hash (pure)

**Files:**
- Create: `src/adapters/crmops/rows.ts`
- Test: `src/__tests__/crmops-rows.test.ts`

**Interfaces:**
- Consumes: `STANDARD_COLUMNS`, `DEDUPED_AGAINST_STANDARD` from `src/adapters/crmops/columns.js` (Task 1) — reused so the outbound-property skip list can never drift from Task 1's reserved-column check
- Produces: `rowToProperties(manifest, row)`, `personizeOwned(manifest): string[]`, `propertiesToRow(manifest, properties)`, `contentHash(manifest, row): string`, `recordKeyOf(manifest, row): string | undefined`, `laneFor(row): "properties" | "memorize"`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { rowToProperties, personizeOwned, propertiesToRow, contentHash, recordKeyOf, laneFor } from "../adapters/crmops/rows.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "job_title", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
    { systemName: "buying_stage", type: "text", source: "extracted" },
  ],
} as any;

describe("crmops row mapping", () => {
  test("outbound sends every non-null mapped property", () => {
    const props = rowToProperties(manifest, { email: "ada@acme.com", job_title: "CTO", ai_score: null, sync_state: "pending" });
    assert.deepEqual(props, { email: "ada@acme.com", job_title: "CTO" });
  });

  test("sync metadata never leaks into Personize properties", () => {
    const props = rowToProperties(manifest, { email: "a@b.com", content_hash: "x", attempts: 3, payload: {} });
    assert.equal("content_hash" in props, false);
    assert.equal("attempts" in props, false);
  });

  test("crm_record_id and crm_source DO reach Personize when the manifest declares them", () => {
    // contacts.json/companies.json declare both as CRM-sourced properties, and
    // crm-writeback.ts reads crm_record_id on the Personize side to know which
    // native CRM record to PATCH. They live in STANDARD_COLUMNS too, but that
    // must not make rowToProperties treat them as internal bookkeeping.
    const withCrmIdentity = {
      slug: "contacts",
      primaryKeyField: "email",
      properties: [
        { systemName: "email", type: "text", source: "crm" },
        { systemName: "crm_record_id", type: "text", source: "crm" },
        { systemName: "crm_source", type: "text", source: "crm" },
      ],
    } as any;
    const props = rowToProperties(withCrmIdentity, { email: "a@b.com", crm_record_id: "0031234", crm_source: "HubSpot", attempts: 2 });
    assert.deepEqual(props, { email: "a@b.com", crm_record_id: "0031234", crm_source: "HubSpot" });
  });

  test("only AI-derived properties are Personize-owned", () => {
    assert.deepEqual(personizeOwned(manifest).sort(), ["ai_score", "buying_stage"]);
  });

  test("inbound never overwrites CRM-owned columns", () => {
    const row = propertiesToRow(manifest, { email: "hacked@evil.com", job_title: "CEO", ai_score: 91, buying_stage: "Evaluation" });
    assert.deepEqual(row, { ai_score: 91, buying_stage: "Evaluation" });
  });

  test("the hash covers business data and ignores sync metadata", () => {
    const a = contentHash(manifest, { email: "a@b.com", ai_score: 5, attempts: 1, updated_at: "2026-01-01" });
    const b = contentHash(manifest, { email: "a@b.com", ai_score: 5, attempts: 99, updated_at: "2026-06-06" });
    assert.equal(a, b, "sync metadata must not change the hash");
    assert.notEqual(a, contentHash(manifest, { email: "a@b.com", ai_score: 6 }));
  });

  test("the hash covers content, so edited raw text is re-memorized", () => {
    const a = contentHash(manifest, { email: "a@b.com", content: "first draft" });
    const b = contentHash(manifest, { email: "a@b.com", content: "second draft" });
    assert.notEqual(a, b);
  });

  test("record_key comes from the manifest primary key, normalized", () => {
    assert.equal(recordKeyOf(manifest, { email: "  Ada@ACME.com " }), "ada@acme.com");
    assert.equal(recordKeyOf(manifest, {}), undefined);
  });

  test("lane is decided by content, and can be forced per row", () => {
    assert.equal(laneFor({ memorize_mode: "auto" }), "properties");
    assert.equal(laneFor({ memorize_mode: "auto", content: "Ada is CTO" }), "memorize");
    assert.equal(laneFor({ memorize_mode: "properties", content: "ignored" }), "properties");
    assert.equal(laneFor({ memorize_mode: "memorize", content: "Ada is CTO" }), "memorize");
  });

  test("forcing memorize with no content falls back rather than sending an empty extraction", () => {
    assert.equal(laneFor({ memorize_mode: "memorize", content: null }), "properties");
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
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

export function rowToProperties(manifest: CollectionManifest, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of manifest.properties) {
    if (METADATA.has(p.systemName)) continue;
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

/** Business data only — plus `content`, so edited raw text is re-memorized. */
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
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 9 tests.
- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/rows.ts src/__tests__/crmops-rows.test.ts
git commit -m "feat(crmops): row mapping, ownership split, lane selection and hashing"
```

---

### Task 6: Queue claim, completion and backoff

**Files:**
- Create: `src/adapters/crmops/queue.ts`
- Test: `src/__tests__/crmops-queue.test.ts`

**Interfaces:**
- Produces: `claimSql(table): string`, `completeSql(table): string`, `failSql(table): string`, `batchPendingSql(table): string`, `backoffSeconds(attempts): number`, `claimBatch(manifest, limit)`, `markSynced(manifest, id, recordId, hash)`, `markFailed(manifest, id, error, attempts)`, `markBatchQueued(manifest, ids, jobId, hashes)`, `queueDepth(manifest)`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { claimSql, completeSql, failSql, backoffSeconds, batchPendingSql } from "../adapters/crmops/queue.js";

describe("crmops queue", () => {
  test("claiming is concurrency safe", () => {
    const sql = claimSql("crmops.contacts");
    assert.match(sql, /for update skip locked/i);
    assert.match(sql, /sync_state\s*=\s*'in_progress'/i);
    assert.match(sql, /attempts\s*=\s*attempts\s*\+\s*1/i);
  });

  test("claiming respects the backoff window", () => {
    assert.match(claimSql("crmops.contacts"), /next_attempt_at is null or next_attempt_at <= now\(\)/i);
  });

  test("completion records the hash so an unchanged row is not resent", () => {
    const sql = completeSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'synced'/i);
    assert.match(sql, /content_hash/);
    assert.match(sql, /synced_to_personize_at\s*=\s*now\(\)/i);
  });

  test("failure keeps the row queryable and schedules a retry", () => {
    const sql = failSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'failed'/i);
    assert.match(sql, /last_error/);
    assert.match(sql, /next_attempt_at/);
  });

  test("batched rows park in their own state with the job id", () => {
    const sql = batchPendingSql("crmops.contacts");
    assert.match(sql, /sync_state\s*=\s*'batch_pending'/i);
    assert.match(sql, /batch_job_id/);
  });

  test("backoff grows exponentially and is capped", () => {
    assert.equal(backoffSeconds(1), 60);
    assert.equal(backoffSeconds(2), 120);
    assert.equal(backoffSeconds(3), 240);
    assert.equal(backoffSeconds(99), 3600, "cap so a poison row retries hourly, not never");
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
import type { CollectionManifest } from "../../core/lib/crm-field-map.js";
import { tableName } from "./columns.js";
import { crmopsPool, withSuppression } from "./pool.js";

const MAX_BACKOFF_SECONDS = 3600;

/** 1 -> 60s, 2 -> 120s, 3 -> 240s ... capped at an hour. */
export function backoffSeconds(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_SECONDS);
}

export function claimSql(table: string): string {
  return `update ${table} set sync_state = 'in_progress', attempts = attempts + 1
where id in (
  select id from ${table}
  where sync_state in ('pending', 'failed')
    and (next_attempt_at is null or next_attempt_at <= now())
  order by updated_at
  limit $1
  for update skip locked
)
returning *`;
}

export function completeSql(table: string): string {
  return `update ${table}
set sync_state = 'synced', personize_record_id = $2, content_hash = $3,
    synced_to_personize_at = now(), last_error = null, next_attempt_at = null
where id = $1`;
}

export function failSql(table: string): string {
  return `update ${table}
set sync_state = 'failed', last_error = $2,
    next_attempt_at = now() + ($3 || ' seconds')::interval
where id = $1`;
}

/** Rows handed to the async batch API wait here until the job is polled. */
export function batchPendingSql(table: string): string {
  return `update ${table}
set sync_state = 'batch_pending', batch_job_id = $2, content_hash = $3
where id = any($1::bigint[])`;
}

export async function claimBatch(manifest: CollectionManifest, limit: number): Promise<Record<string, unknown>[]> {
  return withSuppression(async (client) => {
    const res = await client.query(claimSql(tableName(manifest.slug)), [limit]);
    return res.rows as Record<string, unknown>[];
  });
}

export async function markSynced(manifest: CollectionManifest, id: number, personizeRecordId: string | undefined, hash: string): Promise<void> {
  await withSuppression(async (client) => {
    await client.query(completeSql(tableName(manifest.slug)), [id, personizeRecordId ?? null, hash]);
  });
}

export async function markFailed(manifest: CollectionManifest, id: number, error: string, attempts: number): Promise<void> {
  await withSuppression(async (client) => {
    await client.query(failSql(tableName(manifest.slug)), [id, error.slice(0, 500), backoffSeconds(attempts)]);
  });
}

export async function markBatchQueued(manifest: CollectionManifest, ids: number[], jobId: string, hash: string): Promise<void> {
  await withSuppression(async (client) => {
    await client.query(batchPendingSql(tableName(manifest.slug)), [ids, jobId, hash]);
  });
}

export async function queueDepth(manifest: CollectionManifest): Promise<Record<string, number>> {
  const res = await crmopsPool().query(
    `select sync_state, count(*)::int as n from ${tableName(manifest.slug)} group by sync_state`,
  );
  return Object.fromEntries(res.rows.map((r: { sync_state: string; n: number }) => [r.sync_state, r.n]));
}
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 6 tests.
- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/queue.ts src/__tests__/crmops-queue.test.ts
git commit -m "feat(crmops): SKIP LOCKED queue with backoff and batch parking state"
```

---

### Task 7: `crmops.sync-out` — two lanes, properties and batch memorize

**Files:**
- Create: `src/core/operations/impl/crmops-sync-out.ts`
- Modify: `src/core/operations/registry.ts`
- Test: `src/__tests__/crmops-sync-out.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 5, 6; `setProperties` from `src/core/lib/persist.js`; `client` from `src/core/config.js`
- Produces: `syncOutBatch(manifest, rows, deps): Promise<SyncOutResult>` with `interface SyncOutResult { written: number; skipped: number; failed: number; batched: number }`, `interface SyncOutDeps { saveProperties; saveBulk; markSynced; markFailed; markBatchQueued }`, `export const crmopsSyncOut: OperationEntry`

The customer lands raw data; we choose the cheapest correct path per row. Rows with no `content` take the model-free properties lane (no tokens at all). Rows with `content` are collected and sent as **one** `/memory/save/bulk` request with `"batch": true`, which is the maximum-cost-saving path, and parked in `batch_pending` until the job is polled.

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS } from "../core/operations/registry.js";
import { syncOutBatch } from "../core/operations/impl/crmops-sync-out.js";
import { contentHash } from "../adapters/crmops/rows.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
  ],
} as any;

function deps(over: Partial<any> = {}) {
  const calls = { properties: [] as any[], bulk: [] as any[], synced: [] as any[], failed: [] as any[], batched: [] as any[] };
  return {
    calls,
    deps: {
      saveProperties: async (p: any) => { calls.properties.push(p); return { recordId: "REC#1" }; },
      saveBulk: async (items: any[]) => { calls.bulk.push(items); return { jobId: "job_1", accepted: items.length }; },
      markSynced: async (...a: any[]) => { calls.synced.push(a); },
      markFailed: async (...a: any[]) => { calls.failed.push(a); },
      markBatchQueued: async (...a: any[]) => { calls.batched.push(a); },
      ...over,
    },
  };
}

describe("crmops.sync-out", () => {
  test("is registered and does not need managed sync", () => {
    const op = OPERATIONS["crmops.sync-out"];
    assert.ok(op, "crmops.sync-out must be registered");
    assert.equal(op.requires?.includes("managedSync") ?? false, false);
  });

  test("an unchanged row is skipped instead of resent", async () => {
    const row: any = { id: 1, email: "ada@acme.com", ai_score: 73, memorize_mode: "auto" };
    row.content_hash = contentHash(manifest, row);
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [row], d);
    assert.equal(calls.properties.length, 0, "unchanged rows must not be written");
    assert.equal(result.skipped, 1);
  });

  test("a content-free row takes the model-free properties lane", async () => {
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [{ id: 2, email: "grace@acme.com", ai_score: 88, content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(calls.bulk.length, 0, "must not spend tokens on a properties-only row");
    assert.equal(calls.properties[0].recordKey, "grace@acme.com");
    assert.deepEqual(calls.properties[0].properties, { email: "grace@acme.com", ai_score: 88 });
    assert.equal(result.written, 1);
  });

  test("rows with content go out as ONE batched bulk request", async () => {
    const rows = [
      { id: 3, email: "a@acme.com", content: "Ada is CTO", content_hash: "stale", memorize_mode: "auto" },
      { id: 4, email: "b@acme.com", content: "Bo is VP", content_hash: "stale", memorize_mode: "auto" },
    ];
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, rows, d);
    assert.equal(calls.bulk.length, 1, "one request for the whole batch, not one per row");
    assert.equal(calls.bulk[0].length, 2);
    assert.equal(result.batched, 2);
    assert.equal(calls.batched.length, 2, "each row is parked against the job id");
  });

  test("the bulk payload carries identity and content per item", async () => {
    const { calls, deps: d } = deps();
    await syncOutBatch(manifest, [{ id: 5, email: "c@acme.com", content: "Note", content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(calls.bulk[0][0].email, "c@acme.com");
    assert.equal(calls.bulk[0][0].content, "Note");
  });

  test("a row can force the properties lane even when it has content", async () => {
    const { calls, deps: d } = deps();
    await syncOutBatch(manifest, [{ id: 6, email: "d@acme.com", content: "ignored", content_hash: "stale", memorize_mode: "properties" }], d);
    assert.equal(calls.bulk.length, 0);
    assert.equal(calls.properties.length, 1);
  });

  test("one bad properties row fails alone and the batch continues", async () => {
    const { calls, deps: d } = deps({
      saveProperties: async (p: any) => {
        if (p.recordKey === "a@acme.com") throw new Error("gateway 500");
        return { recordId: "REC#9" };
      },
    });
    const result = await syncOutBatch(manifest, [
      { id: 7, email: "a@acme.com", ai_score: 1, content_hash: "stale", memorize_mode: "auto" },
      { id: 8, email: "b@acme.com", ai_score: 2, content_hash: "stale", memorize_mode: "auto" },
    ], d);
    assert.equal(result.failed, 1);
    assert.equal(result.written, 1);
    assert.equal(calls.failed.length, 1);
  });

  test("a failed bulk request fails every row in it, not silently nothing", async () => {
    const { calls, deps: d } = deps({ saveBulk: async () => { throw new Error("bulk 503"); } });
    const result = await syncOutBatch(manifest, [
      { id: 9, email: "e@acme.com", content: "x", content_hash: "stale", memorize_mode: "auto" },
      { id: 10, email: "f@acme.com", content: "y", content_hash: "stale", memorize_mode: "auto" },
    ], d);
    assert.equal(result.failed, 2);
    assert.equal(calls.failed.length, 2);
  });

  test("a row with no primary key value is failed, not silently dropped", async () => {
    const { calls, deps: d } = deps();
    const result = await syncOutBatch(manifest, [{ id: 11, email: null, ai_score: 9, content_hash: "stale", memorize_mode: "auto" }], d);
    assert.equal(result.failed, 1);
    assert.match(calls.failed[0][2], /primary key|record_key/i);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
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
  const memorize: Array<{ id: number; hash: string; item: Record<string, unknown> }> = [];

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
        item: { entityType, email: recordKey, content: row.content, properties: rowToProperties(manifest, row) },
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
        await deps.markFailed(manifest, m.id, `bulk memorize failed: ${message}`, 1);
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
          await setProperties({ type: entityType, email: recordKey }, properties);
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
```

Add a `saveBulk` method to the gateway shim in `src/core/lib/gateway-client.ts`, inside the `memory` object, so private mode has the surface this calls:

```typescript
      // Async bulk memorize. `batch: true` is the per-request cost-saving flag.
      async saveBulk(payload: { items: unknown[]; batch?: boolean }) {
        const resp = await http.post("/memory/save/bulk", { items: payload.items, batch: payload.batch === true });
        return { jobId: resp?.jobId, accepted: resp?.accepted ?? 0, deduped: resp?.deduped ?? 0 };
      },

      // Job status for parked batch rows.
      async job(jobId: string) {
        const resp = await http.get(`/memory/jobs/${encodeURIComponent(jobId)}`);
        return { jobId, status: resp?.status, total: resp?.total ?? 0, done: resp?.done ?? 0, failed: resp?.failed ?? 0 };
      },
```

Register `crmopsSyncOut` in `src/core/operations/registry.ts`.

- [ ] **Step 4: Run test to verify it passes** — PASS, 9 tests.
- [ ] **Step 5: Commit**

```bash
git add src/core/operations/impl/crmops-sync-out.ts src/core/lib/gateway-client.ts src/core/operations/registry.ts src/__tests__/crmops-sync-out.test.ts
git commit -m "feat(crmops): sync-out with model-free properties lane and batched memorize lane"
```

---

### Task 8: `crmops.reap-batches` — settle parked batch jobs

**Files:**
- Create: `src/core/operations/impl/crmops-reap-batches.ts`
- Modify: `src/core/operations/registry.ts`
- Test: `src/__tests__/crmops-reap.test.ts`

**Interfaces:**
- Produces: `settleJob(manifest, jobId, status, deps): Promise<{ settled: number; failed: number; pending: number }>`, `export const crmopsReapBatches: OperationEntry`

Rows parked in `batch_pending` need resolving once the async job finishes, otherwise they sit forever and the queue looks healthy while nothing landed.

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { settleJob } from "../core/operations/impl/crmops-reap-batches.js";

const manifest = { slug: "contacts", primaryKeyField: "email", properties: [] } as any;

function deps() {
  const calls = { synced: [] as any[], failed: [] as any[] };
  return {
    calls,
    deps: {
      rowsForJob: async () => [{ id: 1, content_hash: "h1", attempts: 1 }, { id: 2, content_hash: "h2", attempts: 1 }],
      markSynced: async (...a: any[]) => { calls.synced.push(a); },
      markFailed: async (...a: any[]) => { calls.failed.push(a); },
    },
  };
}

describe("crmops batch reaping", () => {
  test("a completed job settles every parked row as synced", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 2, failed: 0 }, d);
    assert.equal(res.settled, 2);
    assert.equal(calls.synced.length, 2);
  });

  test("a job still running leaves rows parked", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "running", total: 2, done: 1, failed: 0 }, d);
    assert.equal(res.pending, 2);
    assert.equal(calls.synced.length, 0);
    assert.equal(calls.failed.length, 0);
  });

  test("a job that reports failures re-queues the rows with the reason", async () => {
    const { calls, deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 0, failed: 2 }, d);
    assert.equal(res.failed, 2);
    assert.match(calls.failed[0][2], /batch job/i);
  });

  test("a partially failed job settles the successes and re-queues the rest", async () => {
    const { deps: d } = deps();
    const res = await settleJob(manifest, "job_1", { status: "done", total: 2, done: 1, failed: 1 }, d);
    assert.equal(res.settled + res.failed, 2);
    assert.ok(res.failed >= 1, "a partial failure must not be reported as a clean success");
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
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
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 4 tests.
- [ ] **Step 5: Commit**

```bash
git add src/core/operations/impl/crmops-reap-batches.ts src/core/operations/registry.ts src/__tests__/crmops-reap.test.ts
git commit -m "feat(crmops): settle parked batch jobs instead of leaving rows queued forever"
```

---

### Task 9: `crmops.sync-in` — Personize back to PG on a watermark

**Files:**
- Create: `src/adapters/crmops/watermark.ts`, `src/core/operations/impl/crmops-sync-in.ts`
- Modify: `src/core/operations/registry.ts`
- Test: `src/__tests__/crmops-sync-in.test.ts`

**Interfaces:**
- Produces: `readWatermark(entity, direction)`, `writeWatermark(entity, direction, cursor)`, `upsertRowSql(manifest, columns): string`, `syncInBatch(manifest, records, deps): Promise<SyncInResult>`, `export const crmopsSyncIn: OperationEntry`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { syncInBatch, upsertRowSql } from "../core/operations/impl/crmops-sync-in.js";

const manifest = {
  slug: "contacts",
  primaryKeyField: "email",
  properties: [
    { systemName: "email", type: "text", source: "crm" },
    { systemName: "job_title", type: "text", source: "crm" },
    { systemName: "ai_score", type: "number", source: "inferred" },
  ],
} as any;

describe("crmops.sync-in", () => {
  test("upsert targets record_key and never updates CRM-owned columns", () => {
    const sql = upsertRowSql(manifest, ["ai_score"]);
    assert.match(sql, /on conflict \(record_key\) do update/i);
    assert.match(sql, /ai_score = excluded\.ai_score/i);
    assert.doesNotMatch(sql, /job_title/, "CRM-owned columns must not appear in the update set");
  });

  test("only AI-derived properties are written back", async () => {
    const writes: any[] = [];
    await syncInBatch(manifest, [{ email: "ada@acme.com", properties: { email: "x@y.com", job_title: "CEO", ai_score: 91 } }], {
      upsert: async (recordKey, values) => { writes.push({ recordKey, values }); },
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].recordKey, "ada@acme.com");
    assert.deepEqual(writes[0].values, { ai_score: 91 });
  });

  test("a record with no AI-derived properties is not written at all", async () => {
    const writes: any[] = [];
    const result = await syncInBatch(manifest, [{ email: "ada@acme.com", properties: { job_title: "CTO" } }], {
      upsert: async (k, v) => { writes.push({ k, v }); },
    });
    assert.equal(writes.length, 0);
    assert.equal(result.skipped, 1);
  });

  test("a record that cannot be keyed is skipped and counted, not thrown", async () => {
    const result = await syncInBatch(manifest, [{ properties: { ai_score: 5 } }], { upsert: async () => undefined });
    assert.equal(result.skipped, 1);
    assert.equal(result.written, 0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

`src/adapters/crmops/watermark.ts`:

```typescript
import { crmopsPool } from "./pool.js";

const DDL = `create table if not exists crmops.sync_watermark (
  entity text not null,
  direction text not null,
  cursor_value timestamptz,
  updated_at timestamptz not null default now(),
  primary key (entity, direction)
)`;

export async function ensureWatermarkTable(): Promise<void> {
  await crmopsPool().query(DDL);
}

export async function readWatermark(entity: string, direction: string): Promise<string | undefined> {
  await ensureWatermarkTable();
  const res = await crmopsPool().query(
    "select cursor_value from crmops.sync_watermark where entity = $1 and direction = $2",
    [entity, direction],
  );
  return res.rows[0]?.cursor_value ? new Date(res.rows[0].cursor_value).toISOString() : undefined;
}

export async function writeWatermark(entity: string, direction: string, cursor: string): Promise<void> {
  await ensureWatermarkTable();
  await crmopsPool().query(
    `insert into crmops.sync_watermark (entity, direction, cursor_value, updated_at)
     values ($1, $2, $3, now())
     on conflict (entity, direction) do update set cursor_value = excluded.cursor_value, updated_at = now()`,
    [entity, direction, cursor],
  );
}
```

`src/core/operations/impl/crmops-sync-in.ts`:

```typescript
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
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 4 tests.
- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/watermark.ts src/core/operations/impl/crmops-sync-in.ts src/core/operations/registry.ts src/__tests__/crmops-sync-in.test.ts
git commit -m "feat(crmops): sync-in with watermark and ownership-restricted upsert"
```

---

### Task 10: Row events wake the dispatcher

**Files:**
- Create: `src/adapters/crmops/events.ts`, `manifests/core/dispatch-routes/crmops-score-contacts.json`
- Test: `src/__tests__/crmops-events.test.ts`

**Interfaces:**
- Consumes: `crmops.row_events` from Task 2; `dispatch`, `type IncomingEvent` from `src/core/engine/dispatcher.js` (both already exported, pre-existing); `crmopsPool`, `crmopsConfigured` from `src/adapters/crmops/pool.js` (Task 4)
- Produces: `claimEventsSql(): string`, `toDispatchEvent(row): DispatchEvent`, `claimRowEvents(limit): Promise<DispatchEvent[]>`, `triggerFromRowEvents(batchSize): Promise<DispatchResult | null>` with `interface DispatchEvent { entity: string; recordKey: string; op: string; changedColumns: string[] }`

> **Corrected mid-plan, before this task was dispatched.** The original brief text for this task assumed the dispatch engine matches an incoming event's fields (entity/op/changed columns) against per-route metadata — a `route.match` field with a `{{event.recordKey}}` templating syntax. Neither exists. Reading `src/core/engine/dispatcher.ts` directly: `dispatch(event: IncomingEvent)` runs a full cycle over **every enabled route's own static `filter` query** (`DispatchRoute.filter_json`, a plain Personize collection filter); the triggering `event`'s fields (`entity_email`/`entity_type_ref`/`payload`) are carried through only as audit/log context (see `webhook-server.ts`'s existing use — it writes the event to the `webhook-events` collection and an orchestrator log entry, then calls `dispatch(event)`) — they never narrow which records a route matches. A real, shipped route (`manifests/core/dispatch-routes/morning-lead-triage.json`) looks like `{route_id, priority, name, description, enabled, filter: {collection, where, limit}, target_type, target_name, max_per_cycle, parallel, concurrency}` — no `match`, no `operation`, no `input`, no templating.
>
> So "row events drive dispatch routes" is corrected to mean what the real architecture actually supports: **a crmops row-change event is a new, additional trigger that wakes a full dispatch cycle**, the same mechanism the webhook server already uses (just without the HTTP round-trip — `dispatch()` is a plain exported async function). It does **not** mean a route fires selectively on which column changed; every route still selects its own records via its own `filter`. The genuine, honest benefit: interchange-table writes lower the latency between "data landed" and "the next scheduled dispatch cycle runs" — a route with a staleness filter (e.g. "score contacts not scored today") gets evaluated sooner instead of waiting for the next cron tick, rather than being fired more precisely.
>
> This task therefore does NOT modify `dispatcher.ts` at all — `dispatch` and `IncomingEvent` are already exported; `events.ts` imports them (one-directional, no circular risk) and adds the new trigger function itself. This keeps a sensitive, 688-line shared file untouched.
>
> Claiming a whole batch of row events and calling `dispatch()` once per row would be wasteful — a single `crmops.sync-out` run can produce dozens of row events, and each `dispatch()` call is a full multi-route cycle, not a cheap per-event check. `triggerFromRowEvents` therefore claims a batch and, if non-empty, calls `dispatch()` **once**, with a synthetic `IncomingEvent` summarizing the batch for the audit trail.

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { claimEventsSql, toDispatchEvent } from "../adapters/crmops/events.js";

describe("crmops row events", () => {
  test("claiming is concurrency safe and only takes unprocessed events", () => {
    const sql = claimEventsSql();
    assert.match(sql, /for update skip locked/i);
    assert.match(sql, /processed_at is null/i);
  });

  test("claiming stamps processed_at so an event fires once", () => {
    assert.match(claimEventsSql(), /set processed_at = now\(\)/i);
  });

  test("a row event becomes a dispatch event", () => {
    const event = toDispatchEvent({ entity: "contacts", record_key: "ada@acme.com", op: "update", changed_columns: ["ai_score"] });
    assert.deepEqual(event, { entity: "contacts", recordKey: "ada@acme.com", op: "update", changedColumns: ["ai_score"] });
  });

  test("a missing changed_columns is an empty list, never undefined", () => {
    assert.deepEqual(toDispatchEvent({ entity: "deals", record_key: "D-1", op: "insert" }).changedColumns, []);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
import { randomUUID } from "node:crypto";
import { crmopsPool, crmopsConfigured } from "./pool.js";
import { dispatch, type IncomingEvent, type DispatchResult } from "../../core/engine/dispatcher.js";
import { logger } from "../../core/lib/logger.js";

export interface DispatchEvent { entity: string; recordKey: string; op: string; changedColumns: string[] }

/** Claim-and-stamp in one statement: an event fires exactly once even with several workers. */
export function claimEventsSql(): string {
  return `update crmops.row_events set processed_at = now()
where id in (
  select id from crmops.row_events
  where processed_at is null
  order by id
  limit $1
  for update skip locked
)
returning entity, record_key, op, changed_columns`;
}

export function toDispatchEvent(row: Record<string, unknown>): DispatchEvent {
  return {
    entity: String(row.entity),
    recordKey: String(row.record_key),
    op: String(row.op),
    changedColumns: (row.changed_columns as string[] | undefined) ?? [],
  };
}

export async function claimRowEvents(limit: number): Promise<DispatchEvent[]> {
  const res = await crmopsPool().query(claimEventsSql(), [limit]);
  return res.rows.map(toDispatchEvent);
}

/**
 * Claim pending crmops row events and, if any exist, wake exactly ONE dispatch
 * cycle — not one per event. dispatch() re-evaluates every enabled route's own
 * filter regardless of what triggered it, so the event here is audit/log
 * context (matching how webhook-server.ts already uses IncomingEvent), not a
 * per-route match key. Returns null when there was nothing to claim, so a
 * caller polling this on a timer can distinguish "woke the engine" from
 * "nothing changed" without inspecting DispatchResult's internals.
 */
export async function triggerFromRowEvents(batchSize: number): Promise<DispatchResult | null> {
  if (!crmopsConfigured()) return null;
  const events = await claimRowEvents(batchSize);
  if (events.length === 0) return null;

  const entities = [...new Set(events.map((e) => e.entity))];
  const incomingEvent: IncomingEvent = {
    event_id: `crmops_${randomUUID().slice(0, 8)}`,
    event_type: "crmops.row_changed",
    entity_type_ref: entities.length === 1 ? entities[0] : undefined,
    payload: { count: events.length, entities, sample: events.slice(0, 10) },
    received_at: new Date().toISOString(),
  };

  logger.info("crmops row events triggered a dispatch cycle", { count: events.length, entities });
  return dispatch(incomingEvent);
}
```

`manifests/core/dispatch-routes/crmops-score-contacts.json` — a real, valid seed route (same shape as `morning-lead-triage.json`) showing what "crmops writes wake this sooner" looks like in practice. Disabled by default so it does not fire before the customer has interchange tables populated:

```json
{
  "route_id": "route_crmops_score_contacts",
  "priority": 20,
  "name": "crmops-score-contacts",
  "description": "Score contacts that landed via the crmops interchange tables and have no AI score yet. Not crmops-specific in how it matches records — it uses the same staleness filter as morning-lead-triage — but crmops row events (Task 10) wake a dispatch cycle sooner than the next scheduled tick, so contacts synced in via crmops get scored with lower latency. Disabled by default: enable once your interchange tables are populated (see docs/CRMOPS.md).",
  "enabled": false,
  "filter": {
    "collection": "contact",
    "where": {
      "ai_score_updated_at": { "lt": "now-1d" }
    },
    "limit": 100
  },
  "target_type": "operation",
  "target_name": "score.lead-quality",
  "max_per_cycle": 50,
  "parallel": true,
  "concurrency": 8
}
```

- [ ] **Step 4: Run test to verify it passes** — PASS, 4 tests.
- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/events.ts manifests/core/dispatch-routes/crmops-score-contacts.json src/__tests__/crmops-events.test.ts
git commit -m "feat(crmops): row events wake a dispatch cycle instead of waiting for the next tick"
```

---

### Task 11: `crmops.migrate`, `crmops.status`, and gateway preflight

**Files:**
- Create: `src/adapters/crmops/preflight.ts`, `src/core/operations/impl/crmops-migrate.ts`, `src/core/operations/impl/crmops-status.ts`
- Modify: `src/core/operations/registry.ts`
- Test: `src/__tests__/crmops-preflight.test.ts`

**Interfaces:**
- Produces: `MIN_GATEWAY_VERSION = "0.6.14"`, `checkGatewayVersion(version: string): { ok: boolean; message?: string }`, `crmopsMigrate`, `crmopsStatus`

- [ ] **Step 1: Write the failing test**

```typescript
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { checkGatewayVersion, MIN_GATEWAY_VERSION } from "../adapters/crmops/preflight.js";

describe("crmops preflight", () => {
  test("the floor is the version that made property writes model-free", () => {
    assert.equal(MIN_GATEWAY_VERSION, "0.6.14");
  });

  test("older gateways are refused with the reason, not a generic error", () => {
    const res = checkGatewayVersion("0.6.11");
    assert.equal(res.ok, false);
    assert.match(res.message!, /0\.6\.14/);
    assert.match(res.message!, /propert/i);
  });

  test("the floor and anything newer passes", () => {
    assert.equal(checkGatewayVersion("0.6.14").ok, true);
    assert.equal(checkGatewayVersion("0.7.0").ok, true);
    assert.equal(checkGatewayVersion("1.0.0").ok, true);
  });

  test("comparison is numeric, not lexicographic", () => {
    assert.equal(checkGatewayVersion("0.6.9").ok, false, "0.6.9 < 0.6.14 numerically");
    assert.equal(checkGatewayVersion("0.10.0").ok, true, "0.10 > 0.6 numerically");
  });

  test("an unreadable version warns rather than blocking", () => {
    const res = checkGatewayVersion("unknown");
    assert.equal(res.ok, true);
    assert.match(res.message!, /could not/i);
  });
});
```

- [ ] **Step 2: Run test to verify it fails** — FAIL, module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
/** Properties-only /memory/save became model-free here, and every identity key kind resolves. */
export const MIN_GATEWAY_VERSION = "0.6.14";

function parts(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function checkGatewayVersion(version: string): { ok: boolean; message?: string } {
  const actual = parts(version);
  const floor = parts(MIN_GATEWAY_VERSION)!;
  if (!actual) {
    return { ok: true, message: `Could not read a gateway version from "${version}" - proceeding, but verify it is >= ${MIN_GATEWAY_VERSION}.` };
  }
  for (let i = 0; i < 3; i++) {
    if (actual[i] > floor[i]) return { ok: true };
    if (actual[i] < floor[i]) {
      return {
        ok: false,
        message: `Gateway ${version} is below the required ${MIN_GATEWAY_VERSION}: properties-only writes are rejected and non-email identity keys do not resolve on retrieve. Upgrade the gateway image.`,
      };
    }
  }
  return { ok: true };
}
```

### Step 3b: gateway shim needs a `version()` method — it doesn't have one yet

Checked directly: `src/core/lib/gateway-client.ts` has no version-check method today. Add one, modeled on the existing `me()` method right above it (same file, same style — bare top-level method, `try/catch`, fails soft):

```typescript
    // Gateway-only: GET /version. Hosted's real SDK class has no such method,
    // so callers must guard with PERSONIZE_MODE === "private" before calling it.
    async version() {
      try {
        const res = await http.get("/version");
        return { success: true, data: { version: String(res?.version ?? "") } };
      } catch (error) {
        logger.warn("gateway.version failed", { error: errMsg(error) });
        return { success: false, data: undefined };
      }
    },
```

Add this as a sibling to `me()` inside the object `createGatewayClient` returns (not nested inside `memory`).

### Step 3c: the two operations

The version floor only matters against the self-hosted gateway — hosted Personize Cloud has no versioning concern (continuously deployed), and its real SDK client has no `.version()` method to call. So the preflight only runs when `PERSONIZE_MODE === "private"`.

`src/core/operations/impl/crmops-migrate.ts`:

```typescript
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
      metrics: result,
    };
  },
};
```

`src/core/operations/impl/crmops-status.ts`:

```typescript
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
```

Register both `crmopsMigrate` and `crmopsStatus` in `src/core/operations/registry.ts` (this will be the fourth and fifth `ALL` array entries this plan adds — Tasks 7, 8, 9 already added three; confirm all five are present and correctly named after your edit).

- [ ] **Step 4: Run test to verify it passes** — PASS, 5 tests (`crmops-preflight.test.ts` only — `crmops-migrate.ts`/`crmops-status.ts` are exercised live in Task 12, same "pure vs I/O" split as every other operation in this plan).

Also run `npx tsc --noEmit` and the full `npm test` suite, since this is the fourth task in this plan to modify the shared `registry.ts`, and the second to modify the shared `gateway-client.ts` (Task 7 was the first, adding `saveBulk`/`job`) — confirm both prior additions are still intact after your edit.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/crmops/preflight.ts src/core/lib/gateway-client.ts src/core/operations/impl/crmops-migrate.ts src/core/operations/impl/crmops-status.ts src/core/operations/registry.ts src/__tests__/crmops-preflight.test.ts
git commit -m "feat(crmops): migrate/status operations and gateway version preflight"
```

---

### Task 12: Mapping reference, docs, and live verification

**Files:**
- Create: `docs/CRMOPS.md`, `docs/examples/crmops-mapping.json`
- Modify: `package.json`, `docs/PERSONIZE-PRIVATE.md`, `README.md`

- [ ] **Step 1: Register every new test file**

Append to the `test` script in `package.json`: `src/__tests__/crmops-columns.test.ts src/__tests__/crmops-ddl.test.ts src/__tests__/crmops-registry.test.ts src/__tests__/crmops-migrate.test.ts src/__tests__/crmops-rows.test.ts src/__tests__/crmops-queue.test.ts src/__tests__/crmops-sync-out.test.ts src/__tests__/crmops-reap.test.ts src/__tests__/crmops-sync-in.test.ts src/__tests__/crmops-events.test.ts src/__tests__/crmops-preflight.test.ts`

- [ ] **Step 2: Write `docs/examples/crmops-mapping.json`**

The worked example customers copy. It shows a full mapping — CRM field to PG column to Personize property, which direction owns each one, and how to add a custom entity and extra columns:

```json
{
  "$comment": "How crmops columns map to CRM fields and Personize properties. Copy a block into manifests/local/collections/<slug>.json to customize. Adding a property here adds a PG column, a Personize collection property, and (when writeback is true) a namespaced CRM field.",
  "entity": {
    "slug": "contacts",
    "table": "crmops.contacts",
    "primaryKeyField": "email",
    "personizeEntityType": "contact",
    "interchange": true
  },
  "directionRules": {
    "source=crm": "You (or your ETL) own it. Written to Personize on sync-out. NEVER overwritten by sync-in.",
    "source=extracted": "Personize extracts it from `content`. Written back into your table by sync-in.",
    "source=inferred": "Personize infers it. Written back into your table by sync-in.",
    "writeback=true": "Also pushed to the CRM's namespaced field (personize_* on HubSpot, Personize_*__c on Salesforce)."
  },
  "columns": [
    {
      "pgColumn": "email",
      "systemName": "email",
      "type": "text",
      "source": "crm",
      "writeback": false,
      "crmFields": { "hubspot": "email", "salesforce": "Email" },
      "note": "primaryKeyField - becomes record_key, normalized to lowercase and trimmed"
    },
    {
      "pgColumn": "job_title",
      "systemName": "job_title",
      "type": "text",
      "source": "crm",
      "writeback": false,
      "crmFields": { "hubspot": "jobtitle", "salesforce": "Title" }
    },
    {
      "pgColumn": "ai_score",
      "systemName": "ai_score",
      "type": "number",
      "source": "inferred",
      "writeback": true,
      "note": "Personize writes this back into your table on sync-in, and onto the CRM record as personize_ai_score"
    },
    {
      "pgColumn": "buying_stage",
      "systemName": "buying_stage",
      "type": "text",
      "source": "extracted",
      "writeback": true,
      "note": "extracted from the `content` column by the memorize lane"
    }
  ],
  "standardColumns": {
    "record_key": "normalized identity, unique per table, derived from primaryKeyField",
    "content": "raw text you land here. Non-empty => the row takes the batched memorize lane (costs tokens). Empty => model-free properties lane (free).",
    "memorize_mode": "auto | properties | memorize. auto decides on content. Force per row.",
    "batch_job_id": "the async batch job this row is parked against",
    "sync_state": "pending | in_progress | batch_pending | synced | failed",
    "attempts": "retry counter, drives capped exponential backoff",
    "next_attempt_at": "not retried before this time",
    "content_hash": "hash of business columns + content; an unchanged row is skipped and costs nothing",
    "origin": "external (you or your ETL) | personize (written by sync-in)",
    "payload": "jsonb escape hatch for anything not worth a column"
  },
  "addingACustomEntity": {
    "step1": "Create manifests/local/collections/tickets.json with slug, primaryKeyField, interchange: true, and your properties.",
    "step2": "Run the crmops.migrate operation. crmops.tickets is created with your columns plus the standard contract.",
    "step3": "Insert rows. Both sync directions and the dispatch events pick it up with no code change.",
    "example": {
      "name": "Tickets",
      "slug": "tickets",
      "primaryKeyField": "ticket_id",
      "interchange": true,
      "properties": [
        { "propertyName": "Ticket ID", "systemName": "ticket_id", "type": "text", "source": "crm", "writeback": false },
        { "propertyName": "Subject", "systemName": "subject", "type": "text", "source": "crm", "writeback": false },
        { "propertyName": "Priority", "systemName": "priority", "type": "options", "source": "crm", "writeback": false },
        { "propertyName": "Churn Risk", "systemName": "churn_risk", "type": "number", "source": "inferred", "writeback": true }
      ]
    }
  },
  "addingAColumnToAnExistingEntity": {
    "step1": "Copy the core manifest to manifests/local/collections/<slug>.json (local overrides core per file).",
    "step2": "Add your property to the properties array.",
    "step3": "Run crmops.migrate. The column is added with ADD COLUMN IF NOT EXISTS - existing data is untouched.",
    "note": "Columns are never dropped or retyped by the tool, so columns you add directly in SQL also survive."
  }
}
```

- [ ] **Step 3: Write `docs/CRMOPS.md`**

Cover: what the tables are and are not (never gateway-owned tables); the standard column contract; the two lanes and their cost difference; the operations and a suggested schedule (`crmops.sync-out` then `crmops.reap-batches` every 5 minutes, `crmops.sync-in` every 15); how to add a custom entity or column, linking `docs/examples/crmops-mapping.json`; the ownership rule; loop prevention; reading the queue with `select sync_state, count(*) from crmops.contacts group by sync_state`; row events and dispatch routes; and the 0.6.14 floor.

- [ ] **Step 4: Run the full suite and typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: all suites pass, no type errors, database tests skipped without `CRMOPS_DATABASE_URL`.

- [ ] **Step 5: Verify live against the throwaway gateway stack**

```bash
export CRMOPS_DATABASE_URL=postgres://personize:personize@localhost:5458/personize
npm run operate -- crmops.migrate
psql "$CRMOPS_DATABASE_URL" -c "\dt crmops.*"
psql "$CRMOPS_DATABASE_URL" -c "insert into crmops.contacts (record_key, email, job_title) values ('ada@acme.com','ada@acme.com','CTO')"
DRY_RUN=false npm run operate -- crmops.sync-out
psql "$CRMOPS_DATABASE_URL" -c "select record_key, sync_state, attempts, content_hash is not null as hashed from crmops.contacts"
psql "$CRMOPS_DATABASE_URL" -c "select entity, record_key, op, changed_columns from crmops.row_events"
DRY_RUN=false npm run operate -- crmops.sync-out
```

Expected: tables exist; the row moves `pending` -> `synced` with a hash recorded; a row event exists for the insert; the second `sync-out` reports it **skipped**, not written. The properties lane needs no LLM key, so this works on the bare stack.

- [ ] **Step 6: Commit**

```bash
git add docs/CRMOPS.md docs/examples/crmops-mapping.json docs/PERSONIZE-PRIVATE.md README.md package.json
git commit -m "docs(crmops): interchange guide, mapping reference and extension recipe"
```

---

## Self-Review

**Spec coverage:** D1 Task 3 · D2 Tasks 3, 12 · D3 Task 1 · D4 Task 2 · D5 Task 5 · D6 Tasks 2, 4, 5, 7 · D7 Task 6 · D8 Task 1 · D9 Task 4 · D10 Task 4. Five business entities: Task 3. Two-way sync: Tasks 7, 9. Batch memorize for cost saving: Tasks 5, 7, 8. Table events triggering work: Tasks 2, 10. Mapping example and extensibility docs: Task 12. Preflight: Task 11.

**Type consistency:** `ColumnDef`, `CollectionManifest`, `Lane`, `SyncOutDeps`, `SyncOutResult`, `SyncInDeps`, `SyncInResult`, `ReapDeps`, `JobStatus`, `DispatchEvent`, `MigrateResult` are each defined once and referenced by the same name everywhere. `tableName()` returns schema-qualified; `indexSql`/`triggerSql` derive the bare name from it. `markSynced`/`markFailed` keep one signature across Tasks 6, 7 and 8.

**Known risk to watch during execution:** Tasks 7 and 9 key `setProperties` and the bulk items on `email`. That is correct for contacts and companies but wrong for `deals`, `products` and `engagements`, whose `record_key` is a CRM id. When the live run in Task 12 reaches those tables, switch to the gateway's custom-key identity (`customKeyName`/`customKeyValue`), verified working on save *and* retrieve on 0.6.14 — the round-trip matrix in `gateway-private-mode-findings-2026-08-10.md` covers exactly this. Do not paper over it by forcing everything through `email`. The `identity_kind` standard column exists to carry that decision per row.
