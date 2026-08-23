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
