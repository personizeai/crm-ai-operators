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
