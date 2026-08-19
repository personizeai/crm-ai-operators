# crmops — a plain-SQL interchange layer for Personize Private

**Status:** design, agreed 2026-08-11 · **Implements:** the "new PG tables + two-way sync" idea

## Problem

Personize Private ships no CRM connectors (hosted-only, re-confirmed on gateway 0.6.14:
`/integrations`, `/datasources`, `/crm`, `/connections` all 404). Today a private customer
either uses our direct HubSpot/Salesforce clients — which means handing us CRM credentials and
accepting our connector coverage — or writes against the gateway REST API themselves.

Both are a poor fit for a customer with a data team. They already have ETL that speaks Postgres,
and mature CRM→Postgres connectors exist for free (Airbyte, Fivetran, Stitch, dbt).

## Solution

Add **our own tables, in our own schema (`crmops`), inside the Postgres the customer already runs
for Personize Private**, and sync two-way between those tables and the gateway.

```
CRM ──(customer's own ETL, or our direct client)──▶ crmops.contacts / companies / deals / …
                                                        │  sync_state · attempts · content_hash
                                                        │  origin · personize_record_id
                                                        ▼
                                        crmops syncer ──▶ POST /memory/save (properties-only)
                                                      ◀── POST /memory/retrieve (filter + watermark)
```

The customer's interface is a table. No API, no keys, no MCP.

### Explicitly NOT this

We do **not** read or write gateway-owned tables. `crmops` is a separate schema we own outright.
The gateway's schema is migration-versioned, bi-temporal and embedding-backed; touching it was
rejected and stays rejected. Colocation is for the customer's operational convenience (one
database to run and back up), nothing more.

## Why it is viable now and was not last week

Gateway 0.6.14 made **properties-only `/memory/save` model-free** (no LLM, no embedding provider)
and fixed **identity resolution for every key kind** (email, websiteUrl, phoneNumber, custom keys)
on both save and retrieve. The PG→Personize leg therefore needs no model and can key on a CRM id
directly. Neither was true on 0.6.13.

## Decisions

### D1 — Manifests are the single source of schema truth
`manifests/core/collections/*.json` (overlaid by `manifests/local/`) already define
`systemName`, `type`, `source`, `writeback` and `crmFields` per property. Those same manifests
already drive Personize collections and CRM custom-field provisioning. `crmops` becomes the third
target of the same definition. Adding a property in one place lands in all three.

### D2 — Extensibility is "drop in a manifest"
A customer adds `manifests/local/collections/tickets.json` and runs `crmops.migrate`. They get
`crmops.tickets` with their columns, participating in both sync directions with no code change.
`manifests/local/` is already gitignored and already overrides core per-file.

### D3 — Real typed columns, plus a jsonb escape hatch
Customers write plain SQL, so manifest properties become real columns with real types. Anything
they want that is not in a manifest goes in `payload jsonb`. Manifest type → PG type:

| manifest | PG |
|---|---|
| `text`, `options` | `text` |
| `number` | `numeric` |
| `boolean` | `boolean` |
| `date` | `timestamptz` |
| `array` | `jsonb` |

`options` deliberately gets no CHECK constraint — option sets change, and a failed insert is a
worse outcome than an unexpected value.

### D4 — Migrations are additive, never destructive
`CREATE SCHEMA IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`. Columns
are never dropped, renamed or retyped by the tool, so a customer's own added columns always
survive and a manifest edit can never destroy data.

### D5 — Field ownership decides sync direction, and it already exists
- **PG → Personize:** every non-null mapped property.
- **Personize → PG:** only properties whose manifest `source` is `inferred` or `extracted` —
  the AI-derived ones Personize owns. CRM-owned firmographics are never written back over the
  customer's data.

### D6 — Loop prevention: content hash + origin + a suppression GUC
Two-way sync ping-pongs unless writes can be told apart.
- `content_hash` over the business columns; the worker skips a row whose hash is unchanged.
- `origin` records who last wrote (`external` | `personize`).
- The syncer sets `SET LOCAL crmops.suppress = 'on'`; the `updated_at`/re-enqueue trigger checks
  `current_setting('crmops.suppress', true)` and does not re-enqueue its own writes.

### D7 — The queue is the table
No broker. `sync_state` + `next_attempt_at` + `attempts`, claimed with
`FOR UPDATE SKIP LOCKED`. Failures get exponential backoff and stay queryable as rows.

### D8 — Standard columns on every crmops table
`id bigserial pk` · `record_key text not null unique` (normalized identity: email / domain /
custom) · `identity_kind text` · `crm_record_id text` · `crm_source text` · `payload jsonb` ·
`personize_record_id text` · `origin text` · `content_hash text` · `sync_state text` ·
`attempts int` · `last_error text` · `next_attempt_at timestamptz` · `updated_at timestamptz` ·
`synced_to_personize_at timestamptz` · `synced_to_crm_at timestamptz` · `deleted_at timestamptz`

### D9 — New dependency: `pg`
The repo has no Postgres driver today. `pg` is the standard, dependency-light choice. This is the
only new runtime dependency.

### D10 — Connection is separate from the gateway's
`CRMOPS_DATABASE_URL`, its own pool with a small `max`. Colocated by default, but pointing it at a
different instance later requires no code change — our batch writes should never be able to
starve pgvector queries.

## Out of scope for v1
- CRM ↔ crmops movement. That is the customer's ETL, or our existing direct clients.
- Hard deletes. `deleted_at` is recorded and propagated as a property; nothing is destroyed.
- A hosted UI. `crmops.status` returns queue depth and failures; that is enough to operate it.
