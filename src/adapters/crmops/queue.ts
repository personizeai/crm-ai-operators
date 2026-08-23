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

/**
 * personize_record_id uses coalesce: reap-batches settles a batched row with no
 * record id to hand back, and a blind `= $2` would wipe an id an earlier
 * properties-lane write had already recorded.
 */
export function completeSql(table: string): string {
  return `update ${table}
set sync_state = 'synced', personize_record_id = coalesce($2, personize_record_id), content_hash = $3,
    synced_to_personize_at = now(), last_error = null, next_attempt_at = null
where id = $1`;
}

/**
 * content_hash is cleared on failure. markBatchQueued writes the hash at PARK
 * time, before the job is known to have succeeded — leaving it in place after a
 * failure would let the next sync-out recompute the same hash, take the
 * skip-unchanged branch, and mark the row `synced` with content that never
 * reached Personize. Clearing it forces a genuine re-send.
 */
export function failSql(table: string): string {
  return `update ${table}
set sync_state = 'failed', last_error = $2, content_hash = null,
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
