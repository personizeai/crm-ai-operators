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

/**
 * Remove rows created by a test run. Fixture rows are forced to sync_state
 * 'pending' by a BEFORE trigger, so anything left behind is claimed by later
 * sync-out runs and written to the live gateway as junk. DELETE is not affected
 * by that trigger, so this is the reliable way to keep the shared queue clean.
 */
export async function cleanupTestRows(prefixes: string[]): Promise<void> {
  if (!process.env.CRMOPS_DATABASE_URL || prefixes.length === 0) return;
  try {
    const { crmopsPool } = await import("../../adapters/crmops/pool.js");
    const pool = crmopsPool();
    for (const table of ["contacts", "companies"]) {
      for (const prefix of prefixes) {
        await pool.query(`delete from crmops.${table} where record_key like $1`, [`${prefix}-%`]);
      }
    }
  } catch {
    // Best-effort cleanup; never fail a test run because teardown could not run.
  }
}
