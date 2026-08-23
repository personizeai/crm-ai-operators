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

  test("CI must never pass this suite vacuously", () => {
    // Locally, skipping is correct: not every developer runs live infrastructure.
    // In CI the integration job exists solely to exercise it, so a missing or
    // mistyped env var must fail loudly instead of silently skipping every test
    // and exiting 0.
    if (!process.env.CI) return;
    const env = integrationEnv();
    assert.ok(
      env.ok,
      `CI ran the integration suite without live infrastructure configured: ${env.ok ? "" : env.reason}`,
    );
  });
});
