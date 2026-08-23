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
