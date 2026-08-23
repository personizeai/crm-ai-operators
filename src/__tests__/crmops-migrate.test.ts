import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { migrateInterchange } from "../adapters/crmops/migrate.js";
import { crmopsConfigured } from "../adapters/crmops/pool.js";

describe("crmops migrate", () => {
  test("a dry run plans every interchange table without a database", async () => {
    const result = await migrateInterchange(true);
    assert.equal(result.dryRun, true);
    assert.ok(result.tables.includes("crmops.contacts"));
    assert.ok(result.tables.includes("crmops.deals"));
    assert.ok(result.statements > 0);
  });

  test("running for real with no URL fails with actionable guidance", async (t) => {
    if (crmopsConfigured()) return t.skip("CRMOPS_DATABASE_URL is set");
    await assert.rejects(() => migrateInterchange(false), /CRMOPS_DATABASE_URL/);
  });

  test("applies and is safe to re-run", async (t) => {
    if (!crmopsConfigured()) return t.skip("CRMOPS_DATABASE_URL not set - skipping live migration");
    const first = await migrateInterchange(false);
    const second = await migrateInterchange(false);
    assert.deepEqual(first.tables, second.tables);
  });
});
