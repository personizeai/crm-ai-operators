import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { interchangeSlugs, loadInterchangeManifests } from "../adapters/crmops/registry.js";

describe("interchange registry", () => {
  test("the five business entities opt in", async () => {
    const slugs = await interchangeSlugs();
    for (const expected of ["contacts", "companies", "deals", "products", "engagements"]) {
      assert.ok(slugs.includes(expected), expected + " should be an interchange collection");
    }
  });

  test("engine-internal collections never get a table", async () => {
    const slugs = await interchangeSlugs();
    for (const internal of ["operation-runs", "orchestrator-config", "orchestrator-logs", "webhook-events", "dispatch-routes"]) {
      assert.ok(!slugs.includes(internal), internal + " must not be an interchange collection");
    }
  });

  test("every interchange manifest has a primary key that is one of its properties", async () => {
    for (const m of await loadInterchangeManifests()) {
      assert.ok(m.primaryKeyField, m.slug + " has no primaryKeyField");
      assert.ok(m.properties.some((p) => p.systemName === m.primaryKeyField), m.slug + " primaryKeyField is not one of its properties");
    }
  });
});
