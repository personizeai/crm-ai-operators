# crmops Integration Tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the crmops interchange layer a real end-to-end test suite that runs in CI against a real Postgres and a real Personize gateway, so the class of bug that unit tests provably missed cannot regress silently.

**Architecture:** A new `test:integration` npm script runs a separate `src/__tests__/integration/` suite serially against live infrastructure brought up by `docker-compose.ci.yml` (Postgres + the public `personize-gateway` image). Tests drive the operations' real `run()` entry points — never the injectable `deps` seam alone — because every Critical bug found in review lived above that seam. CI gains an `integration` job; the existing fast unit job is untouched.

**Tech Stack:** TypeScript, `node --test` (via `tsx`), `pg`, Docker Compose, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-08-11-crmops-pg-interchange-design.md` (the feature being tested) and `docs/CRMOPS.md` (its reference doc).

## Why this plan exists (read before Task 1)

During the final review of the crmops branch, five Critical bugs were found. **All 327 unit tests passed the entire time.** Specifically:

1. `crmops.sync-in` was a **complete production no-op** — `run()` fed `syncInBatch` a record shape that never contained a `.properties` key, so every real record was silently skipped. Unit tests hand-built the expected shape and passed.
2. `crmops.touch_row()` baked one manifest's slug into a **shared** PL/pgSQL function body, so every table's `row_events.entity` was wrong. Only a real migration across multiple manifests exposed it.
3. JS arrays bound to `jsonb` columns serialize as Postgres array literals (`{"a","b"}`), not JSON. Only real Postgres exposed it.
4. `failSql` did not clear `content_hash`, so a failed batch job was marked `synced` on the next pass.
5. `upsertRowSql` omitted `manifest.primaryKeyField` from its INSERT list, creating NULL-identity rows.

Bugs 2-5 require a real Postgres. Bug 1 requires a real gateway response shape. **The tests in this plan exist to catch exactly these.** A test that cannot fail when its bug is reintroduced is worthless — see the Global Constraints.

## Global Constraints

- **Every integration test MUST be mutation-checked.** After the test passes, deliberately reintroduce the bug it guards (edit the source), re-run, and confirm the test FAILS. Then revert the mutation. A test that still passes with the bug present does not count as done and must be strengthened. Record the mutation used and the observed failure in your report.
- **Tests drive operation `run()` entry points** (`crmopsMigrate.run`, `crmopsSyncOut.run`, `crmopsSyncIn.run`, `crmopsReapBatches.run`), not `syncOutBatch`/`syncInBatch` directly. Testing the `deps` seam alone reproduces the exact blind spot that let bug #1 ship. Helpers may call lower-level functions for *setup* and *assertions* only.
- **Env must be set before importing any module under test.** `src/core/config.ts` reads `PERSONIZE_MODE` at module load and `client` is a lazy Proxy; use `await import(...)` after assigning `process.env`.
- **No new runtime dependencies.** Dev-only additions are acceptable only if unavoidable; prefer the standard library and what is already installed.
- **The existing `npm test` script and its 327 tests must remain unchanged and green.** Integration tests go in a separate script so the unit suite stays fast (~13s) and fork-safe.
- **Integration tests self-skip with `t.skip()` when their env is absent**, matching the repo's existing idiom (see `crmops-migrate.test.ts`). Running `npm run test:integration` with no infrastructure must skip cleanly, never fail.
- **Never hardcode credentials that are not local throwaways.** The compose file's key is a local dev value; do not copy real keys into any committed file.
- **Node 20** is the CI runtime (`actions/setup-node@v4`, `node-version: "20"`).

## Verified environment facts (do not re-derive)

- `ghcr.io/personizeai/personize-gateway` is a **public** package; `0.7.0` is the newest tag and pulls anonymously with no secret. `stable` currently equals `0.6.14`.
- The gateway starts with `GATEWAY_DEV_NO_LICENSE=true` and **no** `PERSONIZE_API_KEY` and **no** LLM key. Property-only `/memory/save` is model-free and works in that state.
- The **memorize/batch lane requires an LLM key**, which CI will not have. A submitted batch job returns `{jobId, accepted, deduped}` and then settles to `status:"done", failed:1` with an OpenRouter "No API key found" error. Assert on that real behavior; do not require an LLM key.
- Driving operations end-to-end has been proven to work (feasibility spike): `crmopsMigrate.run()` applied 204 statements across 5 tables, and after seeding a gateway record, `crmopsSyncIn.run()` reported `written: 2` and the row was present in `crmops.contacts` with `origin='personize'`.
- `node-postgres` returns numeric columns as **strings** (`ai_score` came back `"87"`, not `87`). Assert accordingly.
- `crmopsConfigured()` is `Boolean(process.env.CRMOPS_DATABASE_URL)`; `crmopsPool()` throws a documented error when unset.
- `.github/workflows/ci.yml` currently filters `pull_request: branches: [main]`. **PR #25 targets `feat/private-mode-crm-sync` and therefore has 0 checks — no CI has ever run on it.** Task 1 fixes this.

## File Structure

| File | Responsibility |
|---|---|
| `docker-compose.ci.yml` (create) | Postgres + gateway for integration runs, locally and in CI. |
| `.github/workflows/ci.yml` (modify) | Fix the PR trigger; add the `integration` job. |
| `package.json` (modify) | Add `test:integration` script (serial). |
| `src/__tests__/integration/helpers.ts` (create) | Env guard, unique-key generation, gateway seeding, PG query helper, per-run cleanup. |
| `src/__tests__/integration/harness.integration.test.ts` (create) | Proves the harness itself works. |
| `src/__tests__/integration/crmops-sync-in.integration.test.ts` (create) | sync-in e2e: real shape, jsonb arrays, primary-key column, ownership rule. |
| `src/__tests__/integration/crmops-sync-out.integration.test.ts` (create) | sync-out e2e: properties lane, readback, loop prevention. |
| `src/__tests__/integration/crmops-events.integration.test.ts` (create) | Trigger/row-events e2e: per-table `entity` correctness. |
| `docs/CRMOPS.md` (modify) | Document how to run the integration suite. |

---

### Task 1: CI plumbing — compose file, PR trigger fix, integration job

**Files:**
- Create: `docker-compose.ci.yml`
- Modify: `.github/workflows/ci.yml`
- Modify: `package.json` (scripts)

**Interfaces:**
- Produces: `CRMOPS_DATABASE_URL`, `PERSONIZE_GATEWAY_URL`, `PERSONIZE_GATEWAY_KEY`, `PERSONIZE_MODE=private` as the contract every later task's tests read from the environment. Gateway on host port **3070**, Postgres on host port **5470**, database **`crmops_citest`**, gateway key **`local-validation-key-0700-donotship`**.

- [ ] **Step 1: Create `docker-compose.ci.yml`**

```yaml
# Live infrastructure for the crmops integration suite (npm run test:integration).
# Used unchanged by CI and by developers locally.
#
#   docker compose -f docker-compose.ci.yml up -d --wait
#   npm run test:integration
#   docker compose -f docker-compose.ci.yml down -v
#
# The gateway image is a public package and pulls with no credentials.
# GATEWAY_DEV_NO_LICENSE skips licensing; no LLM key is configured, so the
# model-free property lane works and the memorize lane fails by design.
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: personize
      POSTGRES_PASSWORD: personize
      POSTGRES_DB: crmops_citest
    ports:
      - "5470:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U personize -d crmops_citest"]
      interval: 3s
      timeout: 5s
      retries: 20

  gateway:
    image: ghcr.io/personizeai/personize-gateway:0.7.0
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://personize:personize@postgres:5432/crmops_citest
      GATEWAY_API_KEY: local-validation-key-0700-donotship
      GATEWAY_DEV_NO_LICENSE: "true"
    ports:
      - "3070:3000"
```

Note: the gateway image needs `pgvector` for its own embedding storage in some
configurations. If the gateway fails to start against plain `postgres:16` with a
missing-extension error, switch the postgres image to `pgvector/pgvector:pg16`
(same env, same ports) and note the change in your report.

- [ ] **Step 2: Verify the stack comes up and the gateway serves requests**

```bash
docker compose -f docker-compose.ci.yml -p crmopsci up -d --wait
curl -sS http://localhost:3070/version
docker compose -f docker-compose.ci.yml -p crmopsci ps
```

Expected: `/version` returns JSON containing `"version":"0.7.0"`. If `--wait` returns before the gateway is serving (it has no healthcheck), add a short poll loop in the CI step instead and note it in your report.

- [ ] **Step 3: Add the `test:integration` script to `package.json`**

Add alongside the existing `test` script. Integration tests share one database, so they must not run in parallel across files.
Node's test runner spells this `--test-concurrency=1` (`--no-file-parallelism` is a
vitest flag and makes node exit with `bad option`):

```json
"test:integration": "node --import tsx/esm --test --test-concurrency=1 src/__tests__/integration/*.test.ts"
```

Leave the existing `test` script byte-for-byte unchanged.

- [ ] **Step 4: Fix the PR trigger and add the integration job in `.github/workflows/ci.yml`**

Change the trigger so CI runs on **every** pull request, not only those targeting `main` (today, PRs into feature branches get zero checks):

```yaml
on:
  push:
    branches: [main]
  pull_request:
```

Then append this job (keep `typecheck` and `test` exactly as they are):

```yaml
  integration:
    name: Integration tests (live Postgres + gateway)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
          cache: "npm"
      - run: npm ci
      - name: Start Postgres + gateway
        run: docker compose -f docker-compose.ci.yml up -d --wait
      - name: Wait for the gateway to serve
        run: |
          for i in $(seq 1 60); do
            if curl -fsS http://localhost:3070/version >/dev/null 2>&1; then exit 0; fi
            sleep 2
          done
          echo "gateway did not become ready"; exit 1
      - name: Run integration suite
        run: npm run test:integration
        env:
          CRMOPS_DATABASE_URL: postgres://personize:personize@localhost:5470/crmops_citest
          PERSONIZE_MODE: private
          PERSONIZE_GATEWAY_URL: http://localhost:3070
          PERSONIZE_GATEWAY_KEY: local-validation-key-0700-donotship
      - name: Gateway logs on failure
        if: failure()
        run: docker compose -f docker-compose.ci.yml logs gateway
      - name: Tear down
        if: always()
        run: docker compose -f docker-compose.ci.yml down -v
```

- [ ] **Step 5: Prove the existing live migration test actually runs against this stack**

`src/__tests__/crmops-migrate.test.ts` already contains a live test that self-skips without a database. It is in the unit suite, so run that one file with the env set:

```bash
CRMOPS_DATABASE_URL="postgres://personize:personize@localhost:5470/crmops_citest" \
  npx tsx --test src/__tests__/crmops-migrate.test.ts
```

Expected: `applies and is safe to re-run` reports `ok` (NOT `# SKIP`), and the suite reports `pass 2`, `fail 0`.

- [ ] **Step 6: Confirm the unit suite is unchanged**

```bash
npm test
```

Expected: `tests 327`, `fail 0` — identical to before your change.

- [ ] **Step 7: Commit**

```bash
git add docker-compose.ci.yml .github/workflows/ci.yml package.json
git commit -m "ci: run CI on every PR and add a live Postgres+gateway integration job"
```

---

### Task 2: Integration test harness

**Files:**
- Create: `src/__tests__/integration/helpers.ts`
- Create: `src/__tests__/integration/harness.integration.test.ts`

**Interfaces:**
- Consumes: env contract from Task 1.
- Produces, for all later tasks:
  - `integrationEnv(): IntegrationEnv | { ok: false; reason: string }`
  - `setupIntegration(): Promise<{ ctx: any; pool: Pool }>` — sets env, runs `crmopsMigrate.run()` once, returns a live pool and a reusable operation context
  - `uniqueKey(prefix: string): string`
  - `seedGatewayRecord(input): Promise<Response>`
  - `closePool(): Promise<void>` — closes the singleton pool; call once per file from `after()`

- [ ] **Step 1: Write the harness**

```ts
// Shared setup for the crmops integration suite. These tests run against a
// REAL Postgres and a REAL Personize gateway (see docker-compose.ci.yml).
// They self-skip when that infrastructure is not configured.
import type { Pool } from "pg";

export interface IntegrationEnv {
  ok: true;
  dbUrl: string;
  gatewayUrl: string;
  gatewayKey: string;
}

export function integrationEnv(): IntegrationEnv | { ok: false; reason: string } {
  const dbUrl = process.env.CRMOPS_DATABASE_URL;
  const gatewayUrl = process.env.PERSONIZE_GATEWAY_URL;
  const gatewayKey = process.env.PERSONIZE_GATEWAY_KEY;
  if (!dbUrl) return { ok: false, reason: "CRMOPS_DATABASE_URL not set - skipping integration test" };
  if (!gatewayUrl || !gatewayKey) {
    return { ok: false, reason: "PERSONIZE_GATEWAY_URL/KEY not set - skipping integration test" };
  }
  return { ok: true, dbUrl, gatewayUrl, gatewayKey };
}

/** Collision-proof identity value, so repeated runs never share rows. */
export function uniqueKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
}

/**
 * config.ts reads PERSONIZE_MODE at module load and `client` is a lazy Proxy,
 * so PERSONIZE_MODE must be assigned before the first dynamic import of any
 * module that pulls in config. Callers must await this before importing
 * operations.
 */
export async function setupIntegration(): Promise<{ ctx: any; pool: Pool }> {
  const env = integrationEnv();
  if (!env.ok) throw new Error(env.reason);
  process.env.PERSONIZE_MODE = "private";

  const ctx = { runId: `integration-${Date.now()}`, dryRun: false, mode: "operation" as const };

  const { crmopsMigrate } = await import("../../core/operations/impl/crmops-migrate.js");
  const migrated = await crmopsMigrate.run({}, ctx);
  if (!migrated.ok) throw new Error(`crmops.migrate failed during setup: ${migrated.summary}`);

  const { crmopsPool } = await import("../../adapters/crmops/pool.js");
  return { ctx, pool: crmopsPool() };
}

/** Write a record directly to the gateway, bypassing crmops entirely. */
export async function seedGatewayRecord(input: {
  key: string;
  entityType?: string;
  properties?: Record<string, unknown>;
  content?: string;
}): Promise<Response> {
  const env = integrationEnv();
  if (!env.ok) throw new Error(env.reason);
  const body: Record<string, unknown> = { email: input.key };
  if (input.properties) body.properties = input.properties;
  if (input.content) body.content = input.content;
  if (input.entityType) body.entityType = input.entityType;
  return fetch(`${env.gatewayUrl}/memory/save`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.gatewayKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * crmopsPool() is a module-level SINGLETON. Ending it inside an individual
 * test would break every later test in the same file ("cannot use a pool after
 * calling end"), so tests never end it themselves - each test FILE closes it
 * once from an `after()` hook. Leaving it open would keep the test process
 * alive, so this is required, not optional.
 */
export async function closePool(): Promise<void> {
  if (!process.env.CRMOPS_DATABASE_URL) return;
  try {
    const { crmopsPool } = await import("../../adapters/crmops/pool.js");
    await crmopsPool().end();
  } catch {
    // Already ended, or never created because every test skipped.
  }
}
```

- [ ] **Step 2: Write a smoke test that proves the harness works**

Create `src/__tests__/integration/harness.integration.test.ts`:

```ts
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey } from "./helpers.js";

describe("integration harness", () => {
  after(async () => {
    await closePool();
  });

  test("migrates and exposes the interchange tables", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { pool } = await setupIntegration();
    try {
      const res = await pool.query(
        "select table_name from information_schema.tables where table_schema = 'crmops' order by table_name",
      );
      const names = res.rows.map((r: any) => r.table_name);
      for (const expected of ["companies", "contacts", "deals", "engagements", "products"]) {
        assert.ok(names.includes(expected), `expected crmops.${expected} to exist, got ${names.join(", ")}`);
      }
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("uniqueKey does not collide", () => {
    assert.notEqual(uniqueKey("a"), uniqueKey("a"));
  });
});
```

- [ ] **Step 3: Run it against live infrastructure**

```bash
docker compose -f docker-compose.ci.yml -p crmopsci up -d --wait
CRMOPS_DATABASE_URL="postgres://personize:personize@localhost:5470/crmops_citest" \
PERSONIZE_MODE=private \
PERSONIZE_GATEWAY_URL="http://localhost:3070" \
PERSONIZE_GATEWAY_KEY="local-validation-key-0700-donotship" \
  npm run test:integration
```

Expected: both tests pass, `fail 0`.

- [ ] **Step 4: Confirm it skips cleanly with no infrastructure**

```bash
npm run test:integration
```

Expected: tests report `# SKIP`, `fail 0`. This must never error.

- [ ] **Step 5: Commit**

```bash
git add src/__tests__/integration/helpers.ts src/__tests__/integration/harness.integration.test.ts
git commit -m "test(crmops): integration harness with live Postgres + gateway setup"
```

---

### Task 3: sync-in end-to-end

This is the highest-value task: it guards the bug that made `crmops.sync-in` a silent production no-op.

**Files:**
- Create: `src/__tests__/integration/crmops-sync-in.integration.test.ts`

**Interfaces:**
- Consumes: `setupIntegration`, `seedGatewayRecord`, `uniqueKey`, `closePool`, `integrationEnv` from Task 2.

- [ ] **Step 1: Write the test file**

```ts
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, seedGatewayRecord, closePool, uniqueKey } from "./helpers.js";

describe("crmops.sync-in (live)", () => {
  after(async () => {
    await closePool();
  });

  test("pulls a real gateway record all the way into Postgres", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("syncin");
      const seeded = await seedGatewayRecord({ key, properties: { ai_score: 87 } });
      assert.equal(seeded.status, 200, "gateway seed must succeed");

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      const res = await crmopsSyncIn.run({ limit: 200 }, ctx);
      assert.equal(res.ok, true, `sync-in failed: ${res.summary}`);

      const rows = await pool.query(
        "select record_key, ai_score, origin from crmops.contacts where record_key = $1",
        [key],
      );
      // The regression this guards: run() once fed syncInBatch a record shape
      // with no `.properties` key, so EVERY real record was silently skipped
      // and this row never appeared - while all unit tests passed.
      assert.equal(rows.rowCount, 1, "the seeded record must land in crmops.contacts");
      // node-postgres returns numeric columns as strings.
      assert.equal(String(rows.rows[0].ai_score), "87");
      assert.equal(rows.rows[0].origin, "personize");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("never overwrites a CRM-owned column with Personize's copy", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("ownership");
      // A CRM-owned value that exists only locally.
      await pool.query(
        "insert into crmops.contacts (record_key, email, first_name, origin) values ($1, $1, $2, 'crm')",
        [key, "CRM Name"],
      );
      // first_name is source:"crm" (CRM-owned); ai_score is source:"inferred"
      // (Personize-owned). Personize claims a conflicting first_name plus its
      // own ai_score - only the ai_score may land.
      await seedGatewayRecord({ key, properties: { first_name: "Personize Name", ai_score: 42 } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      const rows = await pool.query(
        "select first_name, ai_score from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rows[0].first_name, "CRM Name", "a CRM-owned column must survive an inbound sync");
      assert.equal(String(rows.rows[0].ai_score), "42", "a Personize-owned column must be updated");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
});
```

- [ ] **Step 2: Run against live infrastructure**

Use the same command block as Task 2 Step 3. Expected: both tests pass.

If the ownership test's insert fails because `crmops.contacts` requires other NOT NULL columns, inspect the real table and add only the columns the schema actually demands — do not weaken the assertions:

```bash
docker compose -f docker-compose.ci.yml -p crmopsci exec -T postgres \
  psql -U personize -d crmops_citest -c "\d crmops.contacts"
```

- [ ] **Step 3: MUTATION CHECK — prove the no-op test fails when the bug returns**

In `src/core/operations/impl/crmops-sync-in.ts`, find `shapeRecord` (the function that builds the record handed to `syncInBatch`) and temporarily reintroduce the original defect: return the record without a usable `properties` key.

Re-run the suite. **Expected: `pulls a real gateway record all the way into Postgres` FAILS** (`rowCount` 0). Then revert:

```bash
git checkout src/core/operations/impl/crmops-sync-in.ts
```

Record the exact mutation and the failure message in your report. If the test still passes, it is not guarding the bug — strengthen it and repeat.

- [ ] **Step 4: MUTATION CHECK — ownership**

Temporarily add a CRM-owned column to the update set built by `upsertRowSql` (so `first_name = excluded.first_name` is emitted). Re-run. **Expected: the ownership test FAILS.** Revert with `git checkout`.

- [ ] **Step 5: Commit**

```bash
git add src/__tests__/integration/crmops-sync-in.integration.test.ts
git commit -m "test(crmops): live sync-in e2e covering the shape no-op and the ownership rule"
```

---

### Task 4: sync-in jsonb arrays and primary-key column

**Files:**
- Modify: `src/__tests__/integration/crmops-sync-in.integration.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 2-3.

- [ ] **Step 1: Confirm the array-typed property (already identified)**

`pain_points` on `manifests/core/collections/contacts.json` is `"type": "array"` with
`"source": "inferred"` — Personize-owned, so `sync-in` legitimately writes it. That is
the property these tests use. Confirm it is still there before writing the test:

```bash
grep -n '"systemName": "pain_points"' manifests/core/collections/contacts.json
```

If it is missing, pick another `"type": "array"` property whose `source` is `inferred`
or `extracted` from the same file and say which you used in your report. Do not invent
a manifest property and do not add one.

- [ ] **Step 2: Add these two tests to the existing describe block**

```ts
  test("stores an array-valued property as real jsonb, not a Postgres array literal", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("jsonb");
      await seedGatewayRecord({ key, properties: { pain_points: ["pricing", "onboarding"] } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      // The regression this guards: node-postgres serializes a bound JS array
      // as {"alpha","beta"} - a Postgres array literal, which is invalid jsonb.
      // Reading it back as jsonb proves it was encoded as JSON.
      const rows = await pool.query(
        "select pain_points from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rowCount, 1);
      const value = rows.rows[0].pain_points;
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      assert.deepEqual(parsed, ["pricing", "onboarding"]);
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("a newly inserted row carries its primary-key column, never a NULL identity", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("pkcol");
      await seedGatewayRecord({ key, properties: { ai_score: 5 } });

      const { crmopsSyncIn } = await import("../../core/operations/impl/crmops-sync-in.js");
      await crmopsSyncIn.run({ limit: 200 }, ctx);

      // The regression this guards: upsertRowSql omitted the manifest's
      // primaryKeyField from its INSERT column list, so inbound-created rows
      // had a NULL email and could never be keyed on the way back out.
      const rows = await pool.query(
        "select email, record_key from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0].email, key, "the primary-key column must be populated on insert");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
```

- [ ] **Step 3: Run and MUTATION CHECK both**

Run the suite; both must pass.

jsonb test: in `crmops-sync-in.ts`, remove the `JSON.stringify` applied to array-typed values before binding (the `prop?.type === "array" ? JSON.stringify(...)` branch) and re-run. **Expected: the jsonb test FAILS** (Postgres rejects the array literal as invalid jsonb input, or the value round-trips wrong). Revert.

Primary-key test: in `upsertRowSql`, drop `manifest.primaryKeyField` from the INSERT column list and re-run. **Expected: that test FAILS** with a NULL email. Revert.

Record both mutations and failures in your report.

- [ ] **Step 4: Commit**

```bash
git add src/__tests__/integration/crmops-sync-in.integration.test.ts
git commit -m "test(crmops): live coverage for jsonb array encoding and inbound primary-key column"
```

---

### Task 5: sync-out end-to-end

**Files:**
- Create: `src/__tests__/integration/crmops-sync-out.integration.test.ts`

**Interfaces:**
- Consumes: harness from Task 2.

- [ ] **Step 1: Write the test file**

```ts
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey } from "./helpers.js";

describe("crmops.sync-out (live)", () => {
  after(async () => {
    await closePool();
  });

  test("pushes a pending row to the gateway and marks it synced", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("syncout");
      await pool.query(
        // first_name is source:"crm". A Personize-owned property (job_title,
        // ai_score, ...) would be EXCLUDED from the outbound payload by
        // rowToProperties(), so this test would push nothing and fail.
        "insert into crmops.contacts (record_key, email, first_name, origin, sync_state) values ($1, $1, $2, 'crm', 'pending')",
        [key, "HeadOfOps"],
      );

      const { crmopsSyncOut } = await import("../../core/operations/impl/crmops-sync-out.js");
      const res = await crmopsSyncOut.run({ limit: 50 }, ctx);
      assert.equal(res.ok, true, `sync-out failed: ${res.summary}`);

      const rows = await pool.query(
        "select sync_state, content_hash from crmops.contacts where record_key = $1",
        [key],
      );
      assert.equal(rows.rows[0].sync_state, "synced");
      assert.ok(rows.rows[0].content_hash, "a synced row must carry the hash it was synced at");

      // And the value must actually be readable back from the gateway.
      const retrieved = await fetch(`${env.gatewayUrl}/memory/retrieve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.gatewayKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: key }),
      });
      assert.equal(retrieved.status, 200);
      const body = await retrieved.text();
      assert.match(body, /HeadOfOps/, "the pushed property must be visible on the gateway");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });

  test("a second run skips an unchanged row instead of rewriting it", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { ctx, pool } = await setupIntegration();
    try {
      const key = uniqueKey("loopstop");
      await pool.query(
        "insert into crmops.contacts (record_key, email, first_name, origin, sync_state) values ($1, $1, 'Analyst', 'crm', 'pending')",
        [key],
      );

      const { crmopsSyncOut } = await import("../../core/operations/impl/crmops-sync-out.js");
      await crmopsSyncOut.run({ limit: 50 }, ctx);

      // Re-arm the row without changing its content; the hash must stop it.
      await pool.query("update crmops.contacts set sync_state = 'pending' where record_key = $1", [key]);
      const second = await crmopsSyncOut.run({ limit: 50 }, ctx);

      assert.equal(second.ok, true);
      assert.ok(
        Number((second.metrics as any)?.skipped ?? 0) >= 1,
        `an unchanged row must be skipped, not rewritten; metrics: ${JSON.stringify(second.metrics)}`,
      );
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
});
```

- [ ] **Step 2: Run against live infrastructure**

Expected: both pass. If the insert violates a NOT NULL constraint, inspect the real schema (see Task 3 Step 2) and add only the required columns.

If `metrics.skipped` is not the actual metric emitted by `crmopsSyncOut.run`, read the operation's return shape and assert on the real field — do not change the operation to fit the test.

- [ ] **Step 3: MUTATION CHECK — failed writes must not be marked synced**

This guards Critical C1 (`persist.setProperties()` fails soft, returning `false`; sync-out once ignored the return value).

Point the gateway at a dead port so every write fails, and confirm the suite notices:

```bash
CRMOPS_DATABASE_URL="postgres://personize:personize@localhost:5470/crmops_citest" \
PERSONIZE_MODE=private \
PERSONIZE_GATEWAY_URL="http://localhost:9" \
PERSONIZE_GATEWAY_KEY="local-validation-key-0700-donotship" \
  npx tsx --test src/__tests__/integration/crmops-sync-out.integration.test.ts
```

**Expected: the first test FAILS** (the row is not `synced`), proving the suite detects an unwritable gateway rather than silently passing. Note the observed `sync_state` in your report. This is a diagnostic run against unmodified source — nothing to revert.

- [ ] **Step 4: Commit**

```bash
git add src/__tests__/integration/crmops-sync-out.integration.test.ts
git commit -m "test(crmops): live sync-out e2e covering push, readback and loop prevention"
```

---

### Task 6: row-events trigger end-to-end

**Files:**
- Create: `src/__tests__/integration/crmops-events.integration.test.ts`

**Interfaces:**
- Consumes: harness from Task 2.

- [ ] **Step 1: Confirm the real event-table column names first**

```bash
grep -n "eventTableSql" -A 20 src/adapters/crmops/ddl.ts
```

Use the actual column names in the test below if they differ from `entity` / `record_key` / `id`. Also confirm the companies identity column from `manifests/core/collections/companies.json` (`primaryKeyField`) rather than assuming `domain`.

- [ ] **Step 2: Write the test**

```ts
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey } from "./helpers.js";

describe("crmops row events (live)", () => {
  after(async () => {
    await closePool();
  });

  test("each table's trigger logs its own table name, not the last-migrated one", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { pool } = await setupIntegration();
    try {
      const contactKey = uniqueKey("evt-contact");
      const companyKey = `evt-company-${Date.now()}.example.com`;

      await pool.query(
        "insert into crmops.contacts (record_key, email, origin) values ($1, $1, 'crm')",
        [contactKey],
      );
      await pool.query(
        "insert into crmops.companies (record_key, domain, origin) values ($1, $1, 'crm')",
        [companyKey],
      );

      // The regression this guards: crmops.touch_row() is ONE shared PL/pgSQL
      // function. It used to bake the migrating manifest's slug into its body as
      // a literal, so whichever manifest migrated last supplied `entity` for
      // every table. It must read TG_TABLE_NAME at fire time instead.
      const contactEvent = await pool.query(
        "select entity from crmops.row_events where record_key = $1 order by id desc limit 1",
        [contactKey],
      );
      const companyEvent = await pool.query(
        "select entity from crmops.row_events where record_key = $1 order by id desc limit 1",
        [companyKey],
      );

      assert.equal(contactEvent.rowCount, 1, "inserting a contact must log a row event");
      assert.equal(companyEvent.rowCount, 1, "inserting a company must log a row event");
      assert.equal(contactEvent.rows[0].entity, "contacts");
      assert.equal(companyEvent.rows[0].entity, "companies");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
});
```

- [ ] **Step 3: Run it**

Expected: passes.

- [ ] **Step 4: MUTATION CHECK**

In `src/adapters/crmops/ddl.ts`, change `triggerSql()` so the function body bakes in a static slug again (replace the `TG_TABLE_NAME` reference with a hardcoded `'contacts'`). The trigger function already exists in the database, so drop the schema to force reinstallation:

```bash
docker compose -f docker-compose.ci.yml -p crmopsci exec -T postgres \
  psql -U personize -d crmops_citest -c "drop schema crmops cascade;"
```

Re-run the test. **Expected: it FAILS** on the companies assertion (`entity` reads `contacts`). Then revert the source, drop the schema again so the correct trigger is reinstalled, and re-run to confirm green.

Record the mutation and failure in your report.

- [ ] **Step 5: Commit**

```bash
git add src/__tests__/integration/crmops-events.integration.test.ts
git commit -m "test(crmops): live row-event trigger coverage for per-table entity naming"
```

---

### Task 7: Document how to run the suite

**Files:**
- Modify: `docs/CRMOPS.md`

- [ ] **Step 1: Add a "Testing" section immediately before the known-limitations section**

Write it from what you actually observed while running the suite — every command below must be one you have run successfully:

```markdown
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

Without that environment the suite skips cleanly rather than failing, so
`npm run test:integration` is safe to run anywhere. CI runs it on every pull
request via the `integration` job, using the same compose file.

The gateway image is public and needs no credentials. No LLM key is configured,
so the model-free property lane works while the memorize/batch lane fails by
design — batch coverage asserts on job submission and failure settlement, not on
model output.
```

- [ ] **Step 2: Verify every command in the section actually works**

Run each command block exactly as written. Fix the doc to match reality, not the other way round.

- [ ] **Step 3: Commit**

```bash
git add docs/CRMOPS.md
git commit -m "docs(crmops): document the integration suite and how to run it"
```

---

## Self-review checklist (controller, before final review)

1. Does `npm test` still report 327 tests, 0 failures?
2. Does `npm run test:integration` skip cleanly with no env, and pass with it?
3. Was every integration test mutation-checked, with the mutation and observed failure recorded?
4. Does `.github/workflows/ci.yml` now trigger on PRs into non-`main` branches?
5. Are there any committed credentials beyond the local throwaway gateway key?
