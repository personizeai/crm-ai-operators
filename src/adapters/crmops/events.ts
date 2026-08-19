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
