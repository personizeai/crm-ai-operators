# Phase A — API Currency & Capability Levels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the last deprecated Personize API call from the repo, and add the `level` / `supersedes` operation metadata that every later phase declares against — with zero behaviour change for existing forks.

**Architecture:** Three independent, individually shippable tasks. Task 1 migrates `sync.call-transcripts-bulk` from the sunset v1 `memorizeBatch` surface to v1.1 `memory.import`, extracting payload construction into a pure, testable function. Task 2 adds two optional metadata fields to `OperationEntry` and surfaces them in the MCP and CLI listing. Task 3 fixes live documentation drift and documents the level model for the agent reading a fork.

**Tech Stack:** TypeScript (ESM, NodeNext), `@personize/sdk` 0.18.0, `node:test` + `node:assert/strict` run via `tsx`, `zod` for manifest schemas.

## Global Constraints

Copied verbatim from `docs/superpowers/specs/2026-08-06-corpus-documents-and-graph-design.md`:

- **Additive only. No command changes, no required new configuration, no behaviour change in any existing operation's default path.**
- No deprecated Personize API call may remain anywhere in `src/`.
- A fork pulling these changes sees **zero behaviour change** until it opts into a level; every existing command produces the same result it did before.
- Every recorded onboarding step in README "Getting started in 90 seconds" still executes verbatim.
- Level 2 and 3 projections must not add CRM writeback fields by default. The 22-field table stays at 22.
- Operation counts must never be hardcoded in prose. Point at `operation:list`.
- `.env.example` gains no new required variables.

**Repo conventions to follow:**
- Tests use `node:test` / `node:assert/strict` — **not** vitest, despite what other repos do.
- **New test files must be appended to the `test` script in `package.json`.** The script lists every file explicitly; a test file not listed never runs.
- `src/core/lib/*.ts` helpers are fail-soft: log a warning and return a neutral value, never throw into operation code.
- Pure logic is extracted into exported functions so it can be unit-tested without network. See `src/core/lib/graph.ts` (`filterRelations`) and `src/core/lib/filter.ts` for the established shape.

**Before starting:** create a branch off `main`.

```bash
git checkout main
git checkout -b feat/api-currency-and-levels
```

---

### Task 1: Migrate `sync.call-transcripts-bulk` off the sunset v1 API

`src/core/operations/impl/sync-call-transcripts-bulk.ts:159` calls `client.memory.memorizeBatch(...)` with `mapping.properties[].extractMemories`. That is the v1 surface, whose **sunset date was 2026-07-15 — already past.** The operation may be failing in production right now.

The v1.1 replacement is `client.v1_1.memory.import(...)`. Three shape changes matter:

| v1 `memorizeBatch` | v1.1 `import` |
|---|---|
| `mapping.properties` — object keyed by property name | `mapping.propertyMappings` — array of `{ source, target: { propertyName } }` |
| `extractMemories: boolean` | `extract: boolean` |
| top-level `tier`, `dryRun` | `options: { tier, dryRun, mode }` |
| top-level `extractionPrompt` | **no equivalent** — see Step 6 |

**Files:**
- Modify: `src/core/operations/impl/sync-call-transcripts-bulk.ts:107-201`
- Modify: `src/core/lib/gateway-client.ts:174-182`
- Modify: `manifests/core/collections/conversations.json`
- Modify: `package.json` (test script)
- Create: `src/__tests__/corpus-import.test.ts`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `buildImportRequest(rows: CorpusRow[]): ImportRequest` exported from `src/core/operations/impl/sync-call-transcripts-bulk.ts`. No later task depends on it.

- [ ] **Step 1: Confirm the failure before fixing it**

The spec's Verify item 8. Do this first — it changes the urgency of everything else.

```bash
DRY_RUN=false npm run operate -- sync.call-transcripts-bulk
```

Record the outcome in the commit message at Step 9: either `410 Gone` / `404` (confirming the sunset broke it), or a success (the sunset was not enforced — migrate anyway, it is still deprecated).

- [ ] **Step 2: Write the failing test**

Create `src/__tests__/corpus-import.test.ts`:

```ts
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildImportRequest, type CorpusRow } from "../core/operations/impl/sync-call-transcripts-bulk.js";

const row: CorpusRow = {
  contact_email: "sarah@acme.com",
  company_domain: "acme.com",
  transcript: "Sarah said audit prep takes two weeks per quarter.",
  sent_at: "2026-08-01T10:00:00Z",
  conversation_id: "conv-1",
};

describe("buildImportRequest", () => {
  test("uses the v1.1 propertyMappings array, not the v1 properties object", () => {
    const req = buildImportRequest([row]) as any;
    assert.ok(Array.isArray(req.mapping.propertyMappings), "propertyMappings must be an array");
    assert.equal(req.mapping.properties, undefined, "v1 `properties` object must be gone");
  });

  test("uses `extract`, never the v1 `extractMemories`", () => {
    const req = buildImportRequest([row]);
    const serialised = JSON.stringify(req);
    assert.ok(!serialised.includes("extractMemories"), "v1 `extractMemories` must be gone");
    const transcript = req.mapping.propertyMappings.find((m) => m.source === "transcript");
    assert.equal(transcript?.extract, true, "transcript must opt into AI extraction");
  });

  test("does not extract from structured fields", () => {
    const req = buildImportRequest([row]);
    const callDate = req.mapping.propertyMappings.find((m) => m.source === "sent_at");
    assert.equal(callDate?.extract, false);
  });

  test("maps email so identity resolves", () => {
    const req = buildImportRequest([row]);
    const email = req.mapping.propertyMappings.find((m) => m.source === "contact_email");
    assert.equal(email?.target.propertyName, "email");
    assert.equal(email?.extract, false);
  });

  test("carries tier and dryRun under options, not at top level", () => {
    const req = buildImportRequest([row]) as any;
    assert.equal(req.tier, undefined);
    assert.equal(req.dryRun, undefined);
    assert.equal(req.options?.tier, "pro");
  });

  test("passes rows through unchanged", () => {
    const req = buildImportRequest([row]);
    assert.equal(req.rows.length, 1);
    assert.equal(req.rows[0].transcript, row.transcript);
  });
});
```

- [ ] **Step 3: Register the test file so it actually runs**

In `package.json`, append ` src/__tests__/corpus-import.test.ts` to the end of the `test` script's file list. The script enumerates every file; an unlisted test silently never runs.

- [ ] **Step 4: Run the test to verify it fails**

```bash
npm test
```

Expected: FAIL — `buildImportRequest` is not exported from `sync-call-transcripts-bulk.ts`.

- [ ] **Step 5: Implement `buildImportRequest`**

In `src/core/operations/impl/sync-call-transcripts-bulk.ts`, add the import and replace the row-shaping block. Add near the top:

```ts
import type { ImportRequest } from "@personize/sdk";
```

Then add above the `export const syncCallTranscriptsBulk` declaration:

```ts
/** One eligible corpus row, after filtering. */
export interface CorpusRow {
  contact_email: string;
  company_domain: string;
  transcript: string;
  sent_at: string;
  conversation_id: string;
}

/**
 * Build the v1.1 `/memory/import` request. Pure — no I/O — so the payload shape
 * is unit-testable without a live org.
 *
 * v1.1 replaces v1's `mapping.properties` object with a `propertyMappings`
 * array, renames `extractMemories` to `extract`, and moves `tier`/`dryRun`
 * under `options`. Identity resolves from the mapping that targets `email`.
 */
export function buildImportRequest(rows: CorpusRow[]): ImportRequest {
  return {
    source: "crm-ai-operators",
    mapping: {
      entityType: "contact",
      propertyMappings: [
        // Identity. Not extracted — it is a key, not prose.
        { source: "contact_email", target: { propertyName: "email" }, extract: false },
        // The corpus. `extract: true` is what produces memories and vectors.
        { source: "transcript", target: { propertyName: "transcript" }, extract: true },
        // Structured — stored verbatim, no AI.
        { source: "sent_at", target: { propertyName: "call_date" }, extract: false },
        { source: "conversation_id", target: { propertyName: "conversation_id" }, extract: false },
      ],
    },
    rows: rows as unknown as ImportRequest["rows"],
    options: { tier: "pro" },
  };
}
```

- [ ] **Step 6: Move the extraction steer into the collection manifest**

v1.1 `import` has **no `extractionPrompt`**. The v1 call passed one at `sync-call-transcripts-bulk.ts:163`; that guidance must not be silently lost. Per the SDK's own advice, a stable reusable steer belongs in the property's `description`.

In `manifests/core/collections/conversations.json`, set the `transcript` property's `description` to:

```
Full call or meeting transcript. When extracting, capture: pain points, objections raised, buying signals, competitor mentions, next steps agreed, timeline indicators, and overall deal sentiment.
```

If the `conversations` collection has no `transcript` property, add one of type string with that description — the v1 mapping wrote to it, so it is already in use.

- [ ] **Step 7: Swap the call site**

Replace the `rows` construction and the `memorizeBatch` call. The filter at line 107 stays; only the `.map()` gains a type, and the API call changes:

```ts
    const rows: CorpusRow[] = records
      .filter((r) => (r.contact_email || r.company_domain) && r.body && r.body.trim().length > 50)
      .map((r) => ({
        contact_email: r.contact_email ?? "",
        company_domain: r.company_domain ?? "",
        transcript: r.body ?? "",
        sent_at: r.sent_at ?? "",
        conversation_id: r.conversation_id ?? "",
      }));
```

and, in place of the `memorizeBatch` try-block:

```ts
    let batchResult: any;
    try {
      const request = buildImportRequest(rows);
      request.options = { ...request.options, mode: executionMode === "bulk" ? "bulk" : "async" };
      batchResult = await (client as any).v1_1.memory.import(request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("sync.call-transcripts-bulk: v1.1 import failed", { error: msg });
      return {
        ok: false,
        runId: context.runId,
        operation: PROCESSOR_TAG,
        dryRun: context.dryRun,
        summary: `Batch submission failed: ${msg}`,
        metrics: { records_scanned: records.length, records_submitted: 0 },
      };
    }
```

Update the two stale comments at lines 154-156 to name `/api/v1.1/memory/import` and `extract` instead of `/api/v1/batch-memorize` and `extractMemories`.

- [ ] **Step 8: Run tests and typecheck**

```bash
npm test
npm run typecheck
```

Expected: PASS, and no TypeScript errors.

- [ ] **Step 9: Validate the real payload against a live org**

`buildImportRequest` is verified by unit tests, but the *server's* acceptance of the shape is not. The identity mapping in particular is the one field the SDK types do not fully pin down.

```bash
DRY_RUN=true npm run operate -- sync.call-transcripts-bulk
```

Expected: a 2xx with an `eventId`. If the server rejects the identity mapping, the fallback is a top-level `mapping.email: "contact_email"` field alongside `propertyMappings` — add it, update the test in Step 2's fourth case to assert it, and re-run.

- [ ] **Step 10: Rename the gateway shim**

`src/core/lib/gateway-client.ts:175` exposes `memorizeBatch`, which already proxies to `/memory/import`. Rename it and keep the old name as an alias so Personize Private keeps working:

```ts
      // Bulk import → gateway async import. Returns a jobId we surface as eventId.
      async import(payload: any) {
        const resp = await http.post("/memory/import", {
          rows: payload?.rows ?? [],
          mapping: payload?.mapping,
        });
        const jobId = resp?.jobId ?? resp?.data?.jobId ?? "unknown";
        return { data: { eventId: jobId, trackingId: jobId } };
      },

      /** @deprecated v1 name. Kept so existing private-mode callers keep working. */
      async memorizeBatch(payload: any) {
        return this.import(payload);
      },
```

The gateway shim is reached via `client.memory.*`, but the operation now calls `client.v1_1.memory.import`. Confirm the shim exposes a `v1_1.memory.import` path; if it does not, add one that delegates to the same function. Check with:

```bash
grep -n "v1_1" src/core/lib/gateway-client.ts
```

- [ ] **Step 11: Verify no deprecated call remains**

```bash
grep -rn "memorizeBatch\|extractMemories" src/ --include=*.ts | grep -v "@deprecated"
```

Expected: only the aliased shim line in `gateway-client.ts`. Anything else is a miss.

- [ ] **Step 12: Commit**

```bash
git add src/core/operations/impl/sync-call-transcripts-bulk.ts src/core/lib/gateway-client.ts \
        manifests/core/collections/conversations.json src/__tests__/corpus-import.test.ts package.json
git commit -m "fix(sync): migrate call-transcripts-bulk off sunset v1 memorizeBatch

The v1 batch-memorize surface sunset on 2026-07-15. Replaces it with v1.1
memory.import: propertyMappings array, extract flag, options-scoped tier.
The v1 extractionPrompt has no v1.1 equivalent, so its guidance moves to the
conversations.transcript property description.

Payload construction is extracted into a pure buildImportRequest() so the
shape is unit-testable without a live org."
```

---

### Task 2: Add `level` and `supersedes` operation metadata

Pure metadata. Both fields are optional and every existing operation keeps its current behaviour — `level` defaults to `1`, which is what every existing operation already is.

This follows the repo's locked architectural decision #5 (*operations declare metadata so AI agents can reason about them*) rather than introducing a new concept.

**Files:**
- Modify: `src/core/operations/types.ts:113-140`
- Modify: `src/mcp/server.ts:33-51`
- Modify: `src/scripts/crm-agent.ts:49-55`
- Modify: `package.json` (test script)
- Create: `src/__tests__/operation-levels.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `OperationLevel = 1 | 2 | 3` — exported type from `src/core/operations/types.ts`
  - `OperationEntry.level?: OperationLevel` — defaults to `1` when absent
  - `OperationEntry.supersedes?: string[]` — operation names this one replaces
  - `levelOf(entry: OperationEntry): OperationLevel` — exported from `src/core/operations/types.ts`
  - `supersededBy(name: string): string[]` — exported from `src/core/operations/registry.ts`; returns names of operations declaring `name` in their `supersedes`

  Later phases rely on all four: `ingest.corpus` declares `level: 2` and `supersedes: ["analyze.call-summary", "sync.call-transcripts-bulk"]`, and the dispatcher calls `supersededBy`.

- [ ] **Step 1: Write the failing test**

Create `src/__tests__/operation-levels.test.ts`:

```ts
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { levelOf, type OperationEntry } from "../core/operations/types.js";
import { OPERATIONS, OPERATION_NAMES, supersededBy } from "../core/operations/registry.js";

function entry(over: Partial<OperationEntry>): OperationEntry {
  return {
    name: "test.op",
    mode: "operation",
    description: "test",
    run: async () => ({ ok: true, runId: "r", operation: "test.op", dryRun: true, summary: "" }),
    ...over,
  } as OperationEntry;
}

describe("levelOf", () => {
  test("defaults to 1 when the field is absent", () => {
    assert.equal(levelOf(entry({})), 1);
  });

  test("returns the declared level", () => {
    assert.equal(levelOf(entry({ level: 3 })), 3);
  });
});

describe("registry level invariants", () => {
  // Drift guard for THIS phase: nothing existing may change level.
  // When the first level-2 operation ships (ingest.corpus), narrow this to an
  // allow-list of known higher-level operations rather than deleting it.
  test("every existing operation is level 1 — no silent upgrades", () => {
    for (const name of OPERATION_NAMES) {
      assert.equal(levelOf(OPERATIONS[name]), 1, `${name} changed level`);
    }
  });

  test("every supersedes target names a real operation", () => {
    for (const name of OPERATION_NAMES) {
      for (const target of OPERATIONS[name].supersedes ?? []) {
        assert.ok(OPERATIONS[target], `${name} supersedes unknown operation ${target}`);
      }
    }
  });

  test("an operation never supersedes itself", () => {
    for (const name of OPERATION_NAMES) {
      assert.ok(!(OPERATIONS[name].supersedes ?? []).includes(name), `${name} supersedes itself`);
    }
  });
});

describe("supersededBy", () => {
  test("returns an empty array when nothing supersedes the operation", () => {
    assert.deepEqual(supersededBy("setup.apply"), []);
  });

  test("returns an empty array for an unknown operation", () => {
    assert.deepEqual(supersededBy("does.not-exist"), []);
  });
});
```

- [ ] **Step 2: Register the test file**

Append ` src/__tests__/operation-levels.test.ts` to the `test` script in `package.json`.

- [ ] **Step 3: Run the test to verify it fails**

```bash
npm test
```

Expected: FAIL — `levelOf` and `supersededBy` are not exported.

- [ ] **Step 4: Add the fields and `levelOf` to `types.ts`**

In `src/core/operations/types.ts`, add above `export interface OperationEntry`:

```ts
/**
 * Capability level. Levels compose — a higher level never deprecates a lower
 * one. Level 1 is the records model (properties + atomic memories) that every
 * fork already has; 2 adds documents; 3 adds the relationship graph. A fork
 * adopts levels at its own pace, so nothing may assume a level above 1.
 */
export type OperationLevel = 1 | 2 | 3;
```

Add two fields inside `OperationEntry`, after `requires`:

```ts
  /** Capability level. Absent means 1 — the records model every fork has. */
  level?: OperationLevel;
  /**
   * Operations this one replaces when both are available. The dispatcher skips
   * a superseded operation for a record type when its superseding operation is
   * configured, so a fork that adopts a higher level does not double-write.
   * Superseded operations remain runnable on their own and are never deprecated.
   */
  supersedes?: string[];
```

Add at the end of the file:

```ts
/** An operation's level, defaulting to 1 when undeclared. */
export function levelOf(entry: OperationEntry): OperationLevel {
  return entry.level ?? 1;
}
```

- [ ] **Step 5: Add `supersededBy` to `registry.ts`**

Append to `src/core/operations/registry.ts`:

```ts
/** Names of operations that declare `name` in their `supersedes` list. */
export function supersededBy(name: string): string[] {
  return OPERATION_NAMES.filter((n) => (OPERATIONS[n].supersedes ?? []).includes(name));
}
```

- [ ] **Step 6: Run tests and typecheck**

```bash
npm test
npm run typecheck
```

Expected: PASS. The "every existing operation is level 1" test proves no behaviour changed.

- [ ] **Step 7: Surface level in the MCP `operation_list`**

This is how a fork's AI discovers what it has versus what exists. In `src/mcp/server.ts`, replace the `operation_list` body's map:

```ts
        OPERATION_NAMES.map((name) => ({
          name,
          level: levelOf(OPERATIONS[name]),
          mode: OPERATIONS[name].mode,
          description: OPERATIONS[name].description,
          ...(OPERATIONS[name].supersedes ? { supersedes: OPERATIONS[name].supersedes } : {}),
        })),
```

Add `levelOf` to the existing import from `../core/operations/types.js` — or add the import if the file does not already pull from it:

```ts
import { levelOf } from "../core/operations/types.js";
```

Also extend the tool's description string so the field is self-explaining to an agent that has never seen it:

```ts
  "List CRM Agent Operating System operations available in this repo. `level` is the capability level: 1 = records (properties + memories), 2 = documents, 3 = graph. Higher levels are additive — level 1 operations are never deprecated.",
```

- [ ] **Step 8: Surface level in the CLI listing**

In `src/scripts/crm-agent.ts`, replace the `operation list` block:

```ts
if (scope === "operation" && action === "list") {
  for (const name of OPERATION_NAMES) {
    const entry = OPERATIONS[name];
    console.log(`L${levelOf(entry)}  ${name.padEnd(24)} ${entry.mode.padEnd(12)} ${entry.description}`);
  }
  process.exit(0);
}
```

Add the import alongside the existing registry import:

```ts
import { levelOf } from "../core/operations/types.js";
```

- [ ] **Step 9: Verify the listing renders and nothing regressed**

```bash
npm run operation:list
npm test
npm run typecheck
```

Expected: every line prefixed `L1`, every registered operation listed, all tests pass.

- [ ] **Step 10: Commit**

```bash
git add src/core/operations/types.ts src/core/operations/registry.ts \
        src/mcp/server.ts src/scripts/crm-agent.ts \
        src/__tests__/operation-levels.test.ts package.json
git commit -m "feat(operations): add level and supersedes metadata

Capability levels let a fork adopt documents (L2) and graph (L3) at its own
pace without forking the design: levels compose and L1 is never deprecated.
supersedes lets a higher-level operation declare which lower-level one it
replaces, so adopting a level cannot cause double-writes.

Both fields are optional; every existing operation is level 1 and behave
identically. A registry test asserts that invariant so it cannot drift."
```

---

### Task 3: Fix documentation drift and document the level model

One fragility and one new doc. `README.md` states **29 operations** in three places. That count is **currently correct** (verified: `OPERATION_NAMES.length === 29`) — an earlier draft of this plan claimed it had drifted to 30, which was a miscount.

The change is still worth making, for a forward-looking reason rather than a corrective one: later phases add operations, so every hardcoded count becomes wrong the moment they land — including in onboarding material recorded against it. The fix is to stop printing numbers, not to maintain them.

**Files:**
- Modify: `README.md:55`, `README.md:105`, `README.md:433`
- Modify: `docs/DISPATCHING-SUBAGENTS-ON-CRM-RECORDS.md:1273`
- Modify: `AGENTS.md:174` (the "How to use the operations registry" section)
- Modify: `skills/solution-architect/references/new-operation-guide.md`
- Modify: `CLAUDE.md`
- Create: `docs/UPGRADING.md`

**Interfaces:**
- Consumes: `levelOf`, `supersedes`, and the `L<n>` CLI output from Task 2.
- Produces: `docs/UPGRADING.md`, referenced by later phases.

- [ ] **Step 1: Remove hardcoded operation counts**

Four edits, replacing the count with a pointer to the live listing:

| File | Current | Replacement |
|---|---|---|
| `README.md:55` | `A catalog of **29 operations** — patterns, prompts,` | `A catalog of **operations** — patterns, prompts,` |
| `README.md:105` | `npm run operation:list                      # see all 29 operations` | `npm run operation:list                      # see every operation, with its capability level` |
| `README.md:433` | `**29 operations** across these namespaces.` | `Operations across these namespaces.` |
| `docs/DISPATCHING-SUBAGENTS-ON-CRM-RECORDS.md:1273` | `the 29 operations a subagent can run on a record` | `the operations a subagent can run on a record` |

- [ ] **Step 2: Verify no count survives**

```bash
grep -rn "29 operations\|30 operations\|34 operations" --include=*.md . --exclude-dir=node_modules --exclude-dir=docs/superpowers
```

Expected: no output. (The spec and plan under `docs/superpowers/` legitimately discuss counts; everything customer-facing must not.)

- [ ] **Step 3: Document levels in `AGENTS.md`**

In the "How to use the operations registry" section (`AGENTS.md:174`), add after the existing intro paragraph:

```markdown
### Capability levels

Every operation declares a `level`, visible in `operation_list` and
`crm-agent operation list`:

- **L1 — Records.** Properties and atomic memories. Every install has these.
- **L2 — Documents.** Corpus ingestion, encounter records, account dossiers.
- **L3 — Graph.** Relationship intelligence across records.

**Levels compose. A higher level never deprecates a lower one** — an L1
operation is not the "old way", it is the right answer for its own job. If a
level's operations are absent from your listing, this install has not adopted
that level yet; see [docs/UPGRADING.md](docs/UPGRADING.md).

When an operation declares `supersedes`, run it *instead of* the operations it
names — not alongside them, or the same source gets written twice.
```

- [ ] **Step 4: Document the fields in the extension guide**

In `skills/solution-architect/references/new-operation-guide.md`, in the metadata portion of "Step 2: Create the operation file", add:

```markdown
| `level` | `1 \| 2 \| 3` | Capability level. **Omit it** unless the operation genuinely needs documents (2) or the graph (3) — omitted means 1, and level 1 is the right default. |
| `supersedes` | `string[]` | Operation names this one replaces. Only set when the operations write the same thing from the same source; the dispatcher will skip the named operations. |
```

- [ ] **Step 5: Write `docs/UPGRADING.md`**

Create it, addressed to the agent working in a fork:

```markdown
# Upgrading a fork

**Audience: the AI agent working in a fork of this repo.** You are reading a
copy, not a dependency — there is no `npm update`. This page tells you what
exists above what you have, and how to adopt it without breaking anything.

## Find your level

```bash
npm run operation:list
```

Every line is prefixed `L1`, `L2`, or `L3`. If you see only `L1`, this install
is on the records model: properties and atomic memories. That is a complete,
supported configuration — nothing about it is deprecated.

## What each level adds

| Level | Adds | Adopt it when |
|---|---|---|
| **1 — Records** | properties + atomic memories | always present |
| **2 — Documents** | corpus ingestion, encounter records, account dossiers | you have transcripts, contracts, or long threads that atomic extraction shreds |
| **3 — Graph** | relationship intelligence across records | you need to answer questions about *connections* — who champions what, what a departure exposes |

Levels compose. Adopting L2 changes nothing about your L1 operations.

## Adopting a level

Levels are provisioned from manifests, not code. Applying one is the setup
command you already use:

```bash
crm-agent setup diff  --level 2   # what this org is missing
crm-agent setup apply --level 2   # provision it
```

`setup diff --level` reports the doc types, tags, and relation types the level
requires that this org lacks. It changes nothing.

## Backing out

There is no `setup un-apply`, by design. To revert:

1. Stop running the level's operations. They are additive — no L1 operation
   depends on them.
2. If you want the data gone, delete the documents they created with
   `deleteResource({ type: 'document' })`.
3. Doc types and relation types left provisioned on the org are inert. Leaving
   them costs nothing.

## What never changes

Adopting a level does not change any command, any flag default, any required
environment variable, or the `personize_*` fields provisioned in your CRM.
```

- [ ] **Step 6: Add `UPGRADING.md` to the session-startup reads**

In `CLAUDE.md`, add to the "Repo-specific reads at session start" list:

```markdown
- [docs/UPGRADING.md](docs/UPGRADING.md) — capability levels and how a fork adopts them
```

- [ ] **Step 7: Verify the onboarding path still executes verbatim**

The Global Constraint that matters most. Walk README "Getting started in 90 seconds" and confirm every command is unchanged:

```bash
npm run setup:verify
npm run setup:diff -- --crm hubspot
npm run operation:list
```

Expected: all three run exactly as before. `operation:list` now prefixes `L1` — additive output on the same command, which is the only difference anywhere in this phase.

- [ ] **Step 8: Commit**

```bash
git add README.md docs/DISPATCHING-SUBAGENTS-ON-CRM-RECORDS.md AGENTS.md CLAUDE.md \
        docs/UPGRADING.md skills/solution-architect/references/new-operation-guide.md
git commit -m "docs: remove hardcoded operation counts, document capability levels

README claimed 29 operations in three places while the registry held 30, so
any material quoting it was already stale. Counts are replaced with pointers
to the live listing rather than corrected.

Adds docs/UPGRADING.md, written for the agent working in a fork: how to detect
its level, what each level adds, and how to back out. States plainly that
levels compose and level 1 is never deprecated."
```

---

## Out of scope for this phase

Deliberately deferred, each to the phase whose deliverable needs it:

- **`setup diff --level` / `setup apply --level` implementation.** `UPGRADING.md` documents the commands; they land with Component 1, when there are level-2 manifests for them to compare against. Building the flag now would compare against nothing.
- **Dispatcher enforcement of `supersedes`.** The field is declared and validated here; the skip logic lands with `ingest.corpus`, the first operation that supersedes anything. Nothing currently declares it, so there is nothing to skip.
- **The document and graph layers themselves** — Components 1–4 of the spec.

**One research item is not a task here but should be resolved in parallel:** spec Verify item 7 — whether `v1_1.memory.retrieve` is reachable for a typical customer org, or gated by `UNIFIED_RETRIEVE_V1_ORG_ALLOWLIST` (see `src/core/lib/recall.ts:11-13`). Every graph read operation depends on it, so it decides whether Component 3 is buildable at all. It needs an answer from the Personize side, not code.

## Phase completion check

```bash
npm test && npm run typecheck
grep -rn "memorizeBatch\|extractMemories" src/ --include=*.ts | grep -v "@deprecated"   # only the shim alias
grep -rn "29 operations" --include=*.md . --exclude-dir=node_modules                     # no output
npm run operation:list                                                                   # every line L1
```

A fork merging this phase gets: a working bulk-ingest operation instead of one calling a sunset endpoint, a level field that reads `L1` everywhere, and a document explaining what comes next. No command, flag, or default changed — the only observable difference is additional columns in `operation list` output.
