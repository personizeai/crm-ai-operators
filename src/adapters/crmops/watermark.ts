import { crmopsPool } from "./pool.js";

const DDL = `create table if not exists crmops.sync_watermark (
  entity text not null,
  direction text not null,
  cursor_value timestamptz,
  updated_at timestamptz not null default now(),
  primary key (entity, direction)
)`;

export async function ensureWatermarkTable(): Promise<void> {
  await crmopsPool().query(DDL);
}

export async function readWatermark(entity: string, direction: string): Promise<string | undefined> {
  await ensureWatermarkTable();
  const res = await crmopsPool().query(
    "select cursor_value from crmops.sync_watermark where entity = $1 and direction = $2",
    [entity, direction],
  );
  return res.rows[0]?.cursor_value ? new Date(res.rows[0].cursor_value).toISOString() : undefined;
}

export async function writeWatermark(entity: string, direction: string, cursor: string): Promise<void> {
  await ensureWatermarkTable();
  await crmopsPool().query(
    `insert into crmops.sync_watermark (entity, direction, cursor_value, updated_at)
     values ($1, $2, $3, now())
     on conflict (entity, direction) do update set cursor_value = excluded.cursor_value, updated_at = now()`,
    [entity, direction, cursor],
  );
}
