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
