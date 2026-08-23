# crmops: the Postgres interchange layer

`crmops` is a schema (`crmops.*`) in a Postgres database you control. It sits
between your CRM/ETL and Personize, so bulk data movement can happen with
plain SQL — `insert`, `update`, `copy`, a nightly ETL job — instead of one API
call per record. It exists for one reason: **moving thousands of rows through
`INSERT`/`UPDATE` is cheap and familiar; moving thousands of rows through
per-record API calls is not.** crmops batches the API side of that trade for
you and gives you a boring, ordinary Postgres table to write to.

This document is the reference. For a worked field-by-field example, see
[`docs/examples/crmops-mapping.json`](examples/crmops-mapping.json).

## What the tables are — and are not

For every collection manifest with `"interchange": true` (today: `contacts`,
`companies`, `deals`, `products`, `engagements` — see
`manifests/core/collections/`), `crmops.migrate` creates a same-named table:
`crmops.contacts`, `crmops.companies`, `crmops.deals`, `crmops.products`,
`crmops.engagements`. Each table has one column per manifest property, plus
the [standard column contract](#the-standard-column-contract) below.

**These are not gateway-owned tables.** Personize (hosted or the self-hosted
gateway) never reads or writes them directly, has no idea they exist, and
never will. They are entirely yours: your ETL, your cron job, your BI tool,
your `psql` session. The `crmops.*` operations (`sync-out`, `sync-in`,
`reap-batches`) are the *only* code that moves data between these tables and
Personize — that traffic goes through the same SDK/gateway path every other
operation in this repo uses (`setProperties` / `memory.saveBulk` /
`client.retrieve`), not a special back door.

Concretely: nothing stops you from writing directly into `crmops.contacts`
with a `COPY` from a CRM export, or from a scheduled job that mirrors a
CRM's native table. crmops does not care how a row got there — it only cares
about `sync_state`.

## The standard column contract

Every crmops table carries these columns in addition to your manifest
properties (see `src/adapters/crmops/columns.ts::STANDARD_COLUMNS` for the
literal DDL):

| Column | Meaning |
|---|---|
| `id` | `bigserial` primary key, internal only. |
| `record_key` | Normalized identity (lowercased, trimmed), derived from the manifest's `primaryKeyField`. Unique per table. This is what Personize keys the record on. |
| `identity_kind` | What kind of identity `record_key` is — `email` by default. Exists so a row can declare its identity kind; **not yet consumed** by `sync-out`/`sync-in` — see [known limitation #1](#1-deals-products-and-engagements-are-keyed-wrong). |
| `crm_record_id` / `crm_source` | The native CRM record id and source system. Deduped against manifest properties of the same name when a manifest also declares them (`contacts.json`/`companies.json` do — `crm-writeback.ts` reads `crm_record_id` on the Personize side to know which native record to `PATCH`). |
| `payload` | `jsonb` escape hatch for anything not worth its own column. Never sent to Personize. |
| `content` | Raw text you land here. Non-empty routes the row through the memorize lane; empty (the default) routes it through the properties lane. See [the two lanes](#the-two-lanes-and-their-cost-difference). |
| `memorize_mode` | `auto` \| `properties` \| `memorize`. `auto` (default) decides from `content`; the other two force a lane regardless of `content`. |
| `batch_job_id` | The async batch job id a row is parked against while it's in the memorize lane, set by `sync-out` and cleared by `reap-batches`. |
| `personize_record_id` | The Personize-side record id, once known. |
| `origin` | `external` (you, or your ETL, wrote this row) or `personize` (this row/these columns were last written by `sync-in`). |
| `content_hash` | SHA-256 of the row's business columns (+ `content` if present). An unchanged row hashes the same on the next `sync-out` pass and is skipped for free — this is the loop-prevention and cost-control mechanism, see below. |
| `sync_state` | `pending` \| `in_progress` \| `batch_pending` \| `synced` \| `failed`. The queue's state machine. |
| `attempts` | Retry counter. Drives capped exponential backoff (`backoffSeconds`: 60s, 120s, 240s, … capped at 1 hour). |
| `last_error` | The most recent error message, truncated to 500 characters, when `sync_state = 'failed'`. |
| `next_attempt_at` | A failed row is not reclaimed by `sync-out` before this timestamp. |
| `updated_at` | Stamped by the row trigger on every insert/update. |
| `synced_to_personize_at` / `synced_to_crm_at` | Bookkeeping timestamps. |
| `deleted_at` | Soft-delete marker; nothing in this plan currently sets or reads it — reserved for a future delete-propagation feature. |

A trigger (`crmops.touch_row()` — one function shared across every table,
installed/redefined by `crmops.migrate`; see
[fixed limitation #4](#4-row_eventsentity-was-unreliable--fixed-after-this-tasks-live-verification)
for the history of getting that sharing right) does three things on every
insert/update, *unless* the write is running inside `withSuppression` (i.e.
it's the syncer's own write, not yours):

1. Stamps `updated_at`.
2. Resets `sync_state` to `pending` (with `attempts`/`next_attempt_at`
   cleared) — so any edit, yours or an ETL's, re-queues the row.
3. Inserts a row into `crmops.row_events` and fires `pg_notify('crmops_row_event', …)` —
   see [row events](#row-events-and-dispatch-routes).

## The two lanes, and their cost difference

Every row takes one of two paths out through `sync-out`, decided by
`laneFor()` (`src/adapters/crmops/rows.ts`):

- **Properties lane** (default, when `content` is empty). A model-free
  `POST /memory/save` with only structured properties — no LLM, no
  embedding provider, no tokens. This is what `contacts`/`companies` exercise
  in ordinary use, and it's the lane that's fully live-verifiable on a bare
  gateway with no LLM key configured (see [Live verification](#live-verification)).
- **Memorize lane** (when `content` is non-empty, or `memorize_mode = "memorize"`).
  Rows are batched into a single `/memory/save/bulk` call with `batch: true`
  and parked at `sync_state = 'batch_pending'` against the returned `jobId`.
  Personize extracts structured properties from `content` through its batch
  API — this is where `source: "extracted"` properties (e.g. `buying_stage`
  in the mapping example) come from, and it costs tokens. `crmops.reap-batches`
  polls the job and settles the parked rows once it reaches a terminal state
  (`done` / `completed` / `completed_with_errors` / `failed`), marking the
  reported-failed count as `failed` and the rest as `synced`.

Use the properties lane for everything you already have structured (CRM
fields, spreadsheet columns). Reserve the memorize lane for genuinely
unstructured text (call notes, email bodies, transcripts) you want Personize
to extract structure from — that's the only case that needs it.

## Loop prevention

Two-way sync without loop prevention means: `sync-out` writes a property,
Personize's response updates the row, the trigger sees a change and re-queues
it, `sync-out` writes it again, forever. Two things stop that:

1. **`content_hash` skip.** `sync-out` computes a hash of the row's business
   columns (see `contentHash()`) before writing. If it matches the
   `content_hash` already stored from the last successful write, the row is
   marked `synced` again with **zero** API calls — `written`/`batched` don't
   increment, `skipped` does. This is the second `crmops.sync-out` run in the
   [live verification](#live-verification) sequence below: identical data,
   reported as skipped.
2. **`withSuppression`.** Every write the sync operations themselves make
   goes through `withSuppression()` (`src/adapters/crmops/pool.ts`), which
   sets `crmops.suppress = 'on'` for that transaction. The row trigger checks
   that setting and, when it's on, skips the re-queue/re-event logic — so the
   syncer's own writes don't create new work for themselves.

Together: a row you edit gets picked up and pushed out exactly once per real
change, not once per sync cycle forever.

## Operations, and a suggested schedule

Five operations, all registered in `src/core/operations/registry.ts` and
runnable via `npm run operate -- <name>`:

| Operation | What it does | Suggested cadence |
|---|---|---|
| `crmops.migrate` | Create/update the crmops tables from interchange-flagged manifests. Additive only — never drops or retypes a column. On private mode, refuses to run below gateway `0.6.14`. | Manual — run once per schema change (new entity, new column). |
| `crmops.sync-out` | Claim pending/failed rows (`FOR UPDATE SKIP LOCKED`), write them via the properties or memorize lane, mark `synced`/`failed`/`batch_pending`. | Every 5 minutes. |
| `crmops.reap-batches` | Poll outstanding batch jobs `sync-out` parked and settle their rows. | Every 5 minutes, immediately after `sync-out`. |
| `crmops.sync-in` | Pull AI-derived (`source: inferred`/`extracted`) properties back from Personize into the crmops tables, incrementally via a per-entity watermark. Never touches `source: crm` columns. | Every 15 minutes. |
| `crmops.status` | Read-only: rows per `sync_state` per table, each table's `sync-in` watermark, and the count of unprocessed row events. | On demand / for a dashboard. |

Put `sync-out` and `reap-batches` on the same 5-minute tick, back to back —
`reap-batches` only has work to do once `sync-out` has parked a batch job,
and running it right after means a memorize-lane row's turnaround is close
to one job-completion cycle rather than up to 5 extra minutes. `sync-in` runs
less often (15 minutes) because it's read-only from your table's perspective
and there's no urgency mirroring Personize-derived properties back — but
tighten it if your use case needs faster read-your-writes on the AI-derived
columns.

## Reading the queue

The fastest way to see what state your interchange tables are in, without
running an operation, is straight SQL:

```sql
select sync_state, count(*) from crmops.contacts group by sync_state;
```

or, across everything at once, `npm run operate -- crmops.status`, which
returns the same breakdown per table plus each table's `sync-in` watermark
and the pending-row-event count as structured JSON — the thing to point a
dashboard or an alert at.

A row stuck at `failed` with a high `attempts` and a `last_error` worth
reading:

```sql
select record_key, attempts, last_error, next_attempt_at
from crmops.contacts where sync_state = 'failed' order by attempts desc;
```

## Row events and dispatch routes

Every insert/update (outside of `withSuppression`) writes a row into
`crmops.row_events` (`entity`, `record_key`, `op`, `changed_columns`) and
fires a `pg_notify('crmops_row_event', …)`. `src/adapters/crmops/events.ts`
exposes `triggerFromRowEvents(batchSize)`: it claims a batch of unprocessed
events (`FOR UPDATE SKIP LOCKED`, so each event fires exactly once even with
several workers) and, if the batch is non-empty, calls the engine's existing
`dispatch()` **once** — not once per event.

This is deliberately not "route X fires because column Y changed on record
Z." The dispatch engine matches routes by each route's own static `filter`
query against the collection (the same mechanism `webhook-server.ts` already
uses), and the triggering event is carried through only as audit/log context.
What a crmops row-change event actually buys you is **lower latency**: a
route with a staleness filter (e.g. "score contacts not scored today," see
`manifests/core/dispatch-routes/crmops-score-contacts.json`, shipped disabled)
gets evaluated sooner, right after data lands, instead of waiting for the
next scheduled tick.

## Adding a custom entity or column

Full detail and copy-paste JSON is in
[`docs/examples/crmops-mapping.json`](examples/crmops-mapping.json). Short
version:

- **New entity** (e.g. `tickets`): drop a manifest at
  `manifests/local/collections/tickets.json` with `primaryKeyField`,
  `"interchange": true`, and a `properties` array. Run `crmops.migrate`.
  `crmops.tickets` appears with your columns plus the standard contract — no
  code change, both sync directions and row events pick it up automatically.
- **New column on an existing entity**: copy the core manifest into
  `manifests/local/collections/<slug>.json` (local overrides core per file —
  see `COLLECTION_DIRS` in `src/core/lib/crm-field-map.ts`), add your
  property, run `crmops.migrate` again. It's `ADD COLUMN IF NOT EXISTS` —
  additive only, existing data untouched, and columns are never dropped or
  retyped, so a column you add directly in SQL survives too.

## The ownership rule

`source: "crm"` properties are yours — `sync-out` writes them out, but
`sync-in` **never** writes them back, no matter what Personize's copy of the
record says. `source: "inferred"` and `source: "extracted"` properties are
Personize's — `sync-in`'s upsert SQL only ever puts those columns in its
`SET` list (`personizeOwned()` in `rows.ts` filters to exactly those two
sources; `upsertRowSql()` builds its `ON CONFLICT` update set from that
filtered set only). The one exception is `manifest.primaryKeyField` itself:
it's carried in the `INSERT` column list — bound to the same value as
`record_key` — so a brand-new row is never created with a NULL identity
column, but it's deliberately left out of the update set, so an existing
row's identity can never be overwritten by an inbound sync either. Net
result, a CRM-owned column can never be clobbered by what comes back from
Personize.

`sync-out` enforces the same rule in reverse: `rowToProperties()` (also in
`rows.ts`) excludes `personizeOwned()` columns from what it sends outbound,
so a value `sync-in` wrote locally is never pushed back out to overwrite a
fresher Personize-side value — and since `contentHash()` is built on
`rowToProperties()`, a change to a Personize-owned column no longer perturbs
the outbound content hash either. One column, one direction of truth, always.

## The 0.6.14 floor

`crmops.migrate` refuses to run in private mode against a gateway below
`0.6.14` (`checkGatewayVersion()` in `src/adapters/crmops/preflight.ts`,
checked via `GET /version` before any DDL runs). That floor exists because,
below it:

- `≤ 0.6.11` rejects a properties-only `/memory/save` outright
  (`content is required`) — the properties lane, which is most of what
  crmops does, would not work at all.
- `0.6.12`–`0.6.13` accept it but answer with an embedding-related verdict
  that the gateway shim treats as failure unless an embedding provider is
  configured.
- `0.6.14` is the first version where properties-only writes are
  unconditionally model-free (`success:true` with no model and no embedding
  provider at all) **and** where every identity key kind — `email`,
  `websiteUrl`, `phoneNumber`, and `customKeyName`/`customKeyValue` —
  resolves correctly on retrieve, not just on save (see
  [known limitation #1](#1-deals-products-and-engagements-are-keyed-wrong)
  below, and `docs/PERSONIZE-PRIVATE.md`'s own writeup of the same floor).

Hosted Personize has no equivalent floor — this only applies to private-mode
deployments running the self-hosted gateway.

## Testing

Unit tests (`npm test`) cover the pure logic: column modelling, SQL generation,
row mapping, queue arithmetic. They need no infrastructure.

The integration suite (`npm run test:integration`) is what actually guards this
feature. It drives the real operation entry points against a real Postgres and a
real Personize gateway, because every Critical bug found in review — a silent
`sync-in` no-op, a shared trigger function reporting the wrong table, JS arrays
encoded as Postgres array literals instead of jsonb — passed the unit suite and
was caught only by live infrastructure.

Bring the stack up and run it:

    docker compose -f docker-compose.ci.yml up -d --wait
    CRMOPS_DATABASE_URL=postgres://personize:personize@localhost:5470/crmops_citest \
    PERSONIZE_MODE=private \
    PERSONIZE_GATEWAY_URL=http://localhost:3070 \
    PERSONIZE_GATEWAY_KEY=local-validation-key-0700-donotship \
      npm run test:integration
    docker compose -f docker-compose.ci.yml down -v

Wait until the gateway is ready (poll `curl -fsS http://localhost:3070/version`) before
running the suite. Without that environment the suite skips cleanly rather than failing, so
`npm run test:integration` is safe to run anywhere. CI runs it on every pull
request via the `integration` job, using the same compose file.

The gateway image is public and needs no credentials. No LLM key is configured,
so the model-free property lane works while the memorize/batch lane fails by
design: `crmops-reap.integration.test.ts` submits a batch job with no LLM key,
confirms it settles as failed, and asserts that `crmops.reap-batches` re-queues
the row with `content_hash` cleared rather than marking it synced.

## Known limitations

### 1. `deals`, `products`, and `engagements` are keyed wrong

**What it means.** `crmops-sync-out.ts` picks the identity field it hands the
gateway with `identityFieldFor(entityType)`: `company` → `websiteUrl`,
everything else → `email`. That is correct for `contacts` (`primaryKeyField:
"email"`) and for `companies` (`primaryKeyField: "domain"`, sent as
`websiteUrl` — the same key every other operation in this repo resolves a
company by; see `act-notify-rep-handoff.ts`, `generate-meeting-brief.ts`,
`generate-proposal.ts`). It is still **wrong** for `deals` (`primaryKeyField:
"deal_id"`), `products`, and `engagements`, whose `record_key` is a CRM id,
not an email — those fall through to the `email` branch, so the gateway is
being told "this record's identity is the email `<crm-id-string>`," which is
not a real email and will not resolve the way you'd expect on retrieve.

**How to work around it today.** Don't rely on `sync-out` for
`deals`/`products`/`engagements` in production yet. `contacts` and
`companies` are fine. The `identity_kind` standard column already exists to
carry a per-row identity decision — it's populated with the default
`'email'` but nothing currently reads it. `sync-in`'s record-key matching (`recordKeyOf` in
`src/adapters/crmops/rows.ts`) is already generic over
`manifest.primaryKeyField`, so a `deals` row already resolves `deal_id`
correctly on the read side — no change needed there.

**What the real fix looks like.** Extend `identityFieldFor` in
`crmops-sync-out.ts` into a per-row branch on the `identity_kind` column:
`email`/`websiteUrl` records keep the current path; anything else uses the
gateway's **custom-key identity** — `customKeyName` + `customKeyValue`. That
last part is the reason this is not a one-line change: neither
`persist.ts`'s `WriteTarget` nor the private-mode gateway shim's
`memory.upsert` (`src/core/lib/gateway-client.ts`) accepts a custom key
today — both already support `email` and `websiteUrl` end to end, which is
why the companies fix was contained. Extending both is the remaining work,
and it follows the SDK's existing
`identityFields.customKeyName`/`customKeySource` pattern already used
elsewhere in this repo (see `src/adapters/personize-sync.ts` and
`crm-field-map.ts`). This is verified working on **both** save and retrieve
on gateway `0.6.14` (`docs/PERSONIZE-PRIVATE.md`'s "Key records on email…"
section documents the same round-trip fix that shipped in `0.6.14`; this
session's earlier gateway investigation confirmed it directly against a
running `0.6.14` instance). This was deliberately **ruled out of scope for
Task 12** — it's real implementation work in an already-reviewed-clean file
(Task 7), not a docs change, and needs its own review pass rather than being
folded in here.

### 2. No pagination for `sync-in`

**What it means.** `crmops.sync-in` fetches Personize-side updates one page
at a time per entity, up to `limit` (default 500), and only advances that
entity's watermark when the page came back **under** the limit
(`shouldAdvanceWatermark()` in `crmops-sync-in.ts`). If an entity's real
backlog of updates persistently sits at or above `limit`, the watermark never
advances — the same page keeps getting re-fetched on every run. This is
**safe** (idempotent upsert, no data corruption, no records skipped) but it
is a **liveness/scale limitation**: forward progress stalls until the
backlog drains below `limit` in one page.

**How to work around it.** Pass a larger `limit` as operation input
(`npm run operate -- crmops.sync-in --input '{"limit": 5000}'`) if a single
entity's backlog regularly exceeds 500. There is currently no automatic
adaptive sizing.

**What the real fix would look like.** True pagination: page through the
gateway's `retrieve` results within a single `sync-in` run (loop until a page
comes back under `pageSize`, or the SDK exposes a cursor/`nextPageToken`),
advancing the watermark only after the *last* page of the backlog has been
consumed, not the first. That's a real change to `fetchUpdatedRecords()` and
the run loop in `crmops-sync-in.ts` — out of scope for this task, noted here
so it isn't mistaken for a bug when someone hits it operating at scale.

### 3. `triggerFromRowEvents` doesn't catch `dispatch()` errors

**What it means.** `triggerFromRowEvents()` in `src/adapters/crmops/events.ts`
calls `return dispatch(incomingEvent)` directly — no `try`/`catch`, no
`.catch()`. Compare `webhook-server.ts`, which calls `dispatch(event)`
fire-and-forget with an explicit `.catch((err) => logger.error(...))` so a
failed dispatch cycle is logged instead of becoming an unhandled rejection.
`triggerFromRowEvents` was built as a plain function returning a `Promise`
(so a caller *can* await and inspect the `DispatchResult`, or handle the
rejection itself) — it deliberately doesn't decide fire-and-forget-with-log
vs. await-and-propagate on its caller's behalf, because Task 10 only built
the trigger function itself, not the thing that calls it on a schedule.

**How to work around it.** Whoever wires `triggerFromRowEvents` into an
actual scheduler or poller (a cron tick, a `LISTEN crmops_row_event` loop,
etc. — none of which this plan builds) needs to decide that policy at the
call site: either `await` it inside a `try`/`catch`, or attach a `.catch()`
the way `webhook-server.ts` does, so one bad dispatch cycle doesn't become an
unhandled promise rejection that could crash the poller process.

**What the real fix would look like.** Not a fix to `events.ts` itself so
much as a rule for the integration code that doesn't exist yet: never call
`triggerFromRowEvents(...)` without handling its rejection, exactly as
`webhook-server.ts` already does for `dispatch()`.

### 4. `row_events.entity` was unreliable — fixed after this task's live verification

**What it was.** `triggerSql()` in `src/adapters/crmops/ddl.ts` installs a
*single, shared* PL/pgSQL function named `crmops.touch_row()` for every
table. It used to bake the manifest's slug into that function's body as a
literal SQL string. `crmops.migrate` calls `triggerSql()` once per
interchange manifest, and each call does `create or replace function
crmops.touch_row()` — so every table's trigger called the *same* function
object, and whichever manifest was processed last had its slug baked in for
every table. `record_key` and `op` were always correct (bound dynamically
from `new.record_key` / `TG_OP`); only `entity` was affected.

**How this was found.** Live-verifying this task's own "a row event exists
for the insert" checkpoint: inserting into `crmops.contacts` produced a row
event with `entity = 'products'`, not `'contacts'`. Reproduced twice,
including after a full truncate-and-single-insert — not transient state, but
exactly what `create or replace function` does when the same function name
is redefined five times in one `migrate` run.

**The fix.** `touch_row()` now reads the table it actually fired on from
`TG_TABLE_NAME` — a PL/pgSQL built-in trigger variable — instead of a value
frozen into the function body at `migrate` time. The function body is now
identical regardless of which manifest's `triggerSql()` call most recently
ran `create or replace function` on it, which is what makes it safe to share
across tables in the first place. Verified two ways: a new regression test
in `crmops-ddl.test.ts` asserts the function-definition statement is
byte-identical across two different manifests (proved it would have caught
the original bug via a `git stash` of the pre-fix code); and live re-running
`crmops.migrate` against the same Postgres this bug was found on, then
inserting into `crmops.contacts` and `crmops.companies` directly, produced
`row_events.entity = 'contacts'` and `'companies'` respectively.

Rows logged before the fix keep their stale `entity` value — `row_events` is
an append-only log, not something the fix rewrites retroactively. If you
migrated before upgrading past this fix, treat any pre-upgrade `entity`
values as unreliable; everything logged after a `crmops.migrate` run with
the fix is correct.

## Live verification

This is what was actually run against a live gateway + Postgres stack to
prove the pipeline end to end (not just unit-tested against a stub). See the
Task 12 report for the full transcript. In short:

```bash
export CRMOPS_DATABASE_URL=postgres://personize:personize@localhost:5458/personize
export PERSONIZE_MODE=private
export PERSONIZE_GATEWAY_URL=http://localhost:3014
export PERSONIZE_GATEWAY_KEY=...

npm run operate -- crmops.migrate
psql "$CRMOPS_DATABASE_URL" -c "\dt crmops.*"
psql "$CRMOPS_DATABASE_URL" -c "insert into crmops.contacts (record_key, email, job_title) values ('ada@acme.com','ada@acme.com','CTO')"
DRY_RUN=false npm run operate -- crmops.sync-out
psql "$CRMOPS_DATABASE_URL" -c "select record_key, sync_state, attempts, content_hash is not null as hashed from crmops.contacts"
psql "$CRMOPS_DATABASE_URL" -c "select entity, record_key, op, changed_columns from crmops.row_events"
DRY_RUN=false npm run operate -- crmops.sync-out
```

**Verified live:** `crmops.migrate` creates the schema and all five tables; a
`contacts` row (correctly email-keyed) round-trips `pending` -> `synced` via
the properties lane with a `content_hash` recorded and is retrievable from
the gateway with the right properties; a row event is written for the
insert; running `sync-out` again immediately afterward claims nothing at all
(the row is already `synced`, not `pending`/`failed` — a stronger
idempotency guarantee than a "skipped" counter). A follow-up no-op `update`
(simulating an ETL re-syncing unchanged data) puts the row back in
`pending`, and a third `sync-out` run then exercises the actual
content-hash skip path: `skipped: 1`, `written: 0`, no API call made — this
is the loop-prevention mechanism itself, proven live. `crmops.sync-in` was
also run live and correctly demonstrated the ownership rule: it left the
`source: "crm"` `email` column alone and wrote back the `source: "extracted"`
`job_title` column (same value, since there's no LLM to normalize it
differently) — exactly the CRM-owned-vs-Personize-owned split this doc
describes. `crmops.status` and `crmops.reap-batches` were also run live and
both reported sane, correct output (the latter: nothing to settle, since no
batch job was ever queued in this all-properties-lane run). All of this
works without any LLM/embedding key configured, because the properties lane
is model-free on `0.6.14`.

Live verification also surfaced a real, previously-undetected bug in the row
event's `entity` column — the shared-trigger-function issue described in
[fixed limitation #4](#4-row_eventsentity-was-unreliable--fixed-after-this-tasks-live-verification).
It was fixed and re-verified live in the same pass, before this doc shipped.

**Not verified live, and why:**
- **The memorize lane** (`content`-bearing rows, `/memory/save/bulk`) — the
  validation gateway in this session has no `OPENROUTER_API_KEY`/
  `OPENAI_API_KEY`/`LLM_API_KEY` configured, so a content-bearing save would
  fail with "No API key found for openrouter" or similar. This matches
  documented gateway behavior (`docs/PERSONIZE-PRIVATE.md`: "An embedding
  provider is still required for everything else — content saves…") and is
  not something this task worked around or faked.
- **`deals`/`products`/`engagements` were touched live, and confirmed the
  expected failure mode rather than being skipped entirely.** A `deals` row
  was inserted and run through `sync-out`: it reported `written: 1` with no
  error (the gateway accepts an arbitrary string as `email` without format
  validation), but a direct `GET`-equivalent retrieve by that same string
  came back `resolutionState: "unresolved"` — the write "succeeded" and the
  record is not actually reachable. This is exactly
  [known limitation #1](#1-deals-products-and-engagements-are-keyed-wrong)
  reproduced live, not a new failure mode.
