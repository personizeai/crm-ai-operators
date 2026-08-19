import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { claimEventsSql, toDispatchEvent } from "../adapters/crmops/events.js";

describe("crmops row events", () => {
  test("claiming is concurrency safe and only takes unprocessed events", () => {
    const sql = claimEventsSql();
    assert.match(sql, /for update skip locked/i);
    assert.match(sql, /processed_at is null/i);
  });

  test("claiming stamps processed_at so an event fires once", () => {
    assert.match(claimEventsSql(), /set processed_at = now\(\)/i);
  });

  test("a row event becomes a dispatch event", () => {
    const event = toDispatchEvent({ entity: "contacts", record_key: "ada@acme.com", op: "update", changed_columns: ["ai_score"] });
    assert.deepEqual(event, { entity: "contacts", recordKey: "ada@acme.com", op: "update", changedColumns: ["ai_score"] });
  });

  test("a missing changed_columns is an empty list, never undefined", () => {
    assert.deepEqual(toDispatchEvent({ entity: "deals", record_key: "D-1", op: "insert" }).changedColumns, []);
  });
});
