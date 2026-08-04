import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { crmSyncImport } from "../core/operations/impl/crm-sync-import.js";

describe("crm.sync-import", () => {
  test("is the sync-in path that does not need Personize-managed datasources", () => {
    assert.equal(crmSyncImport.name, "crm.sync-import");
    assert.equal(crmSyncImport.category, "sync");
    // Gating it on managedSync would make it unavailable on exactly the backend
    // it exists to serve.
    assert.equal(crmSyncImport.requires?.includes("managedSync") ?? false, false);
  });

  test("a Salesforce dry run covers both Lead and Contact so no prospect is missed", async () => {
    const result = await crmSyncImport.run(
      { crm: "salesforce", objects: ["contact"] },
      { runId: "test-run", dryRun: true, crm: "salesforce" } as any,
    );

    const plan = (result.metrics as any).plan.contact;
    assert.deepEqual(plan.objects, ["Contact", "Lead"]);
    // Leads and Contacts must be distinguishable after import, because write-back
    // routes to a different sObject for each.
    assert.equal(plan.soql[0].startsWith("SELECT Id, "), true);
    assert.match(plan.soql[1], /FROM Lead$/);
  });

  test("a dry run reports the plan without calling the CRM or writing records", async () => {
    let fetched = false;
    const original = globalThis.fetch;
    (globalThis as any).fetch = async () => {
      fetched = true;
      return { ok: true, status: 200, text: async () => "{}" } as any;
    };
    try {
      const result = await crmSyncImport.run(
        { crm: "hubspot", objects: ["contact"] },
        { runId: "test-run", dryRun: true, crm: "hubspot" } as any,
      );

      assert.equal(fetched, false);
      assert.equal(result.ok, true);
      assert.equal(result.dryRun, true);
      assert.equal((result.metrics as any).objects[0], "contact");
      assert.equal((result.metrics as any).identity.contact, "email");
    } finally {
      (globalThis as any).fetch = original;
    }
  });
});
