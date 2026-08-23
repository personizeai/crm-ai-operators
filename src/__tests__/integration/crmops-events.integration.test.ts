import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { integrationEnv, setupIntegration, closePool, uniqueKey, cleanupTestRows } from "./helpers.js";

describe("crmops row events (live)", () => {
  after(async () => {
    await cleanupTestRows(["evt-contact", "evt-company"]);
    await closePool();
  });

  test("each table's trigger logs its own table name, not the last-migrated one", async (t) => {
    const env = integrationEnv();
    if (!env.ok) return t.skip(env.reason);

    const { pool } = await setupIntegration();
    try {
      const contactKey = uniqueKey("evt-contact");
      const companyKey = `evt-company-${Date.now()}.example.com`;

      await pool.query(
        "insert into crmops.contacts (record_key, email, origin) values ($1, $1, 'crm')",
        [contactKey],
      );
      await pool.query(
        "insert into crmops.companies (record_key, domain, origin) values ($1, $1, 'crm')",
        [companyKey],
      );

      // The regression this guards: crmops.touch_row() is ONE shared PL/pgSQL
      // function. It used to bake the migrating manifest's slug into its body as
      // a literal, so whichever manifest migrated last supplied `entity` for
      // every table. It must read TG_TABLE_NAME at fire time instead.
      const contactEvent = await pool.query(
        "select entity from crmops.row_events where record_key = $1 order by id desc limit 1",
        [contactKey],
      );
      const companyEvent = await pool.query(
        "select entity from crmops.row_events where record_key = $1 order by id desc limit 1",
        [companyKey],
      );

      assert.equal(contactEvent.rowCount, 1, "inserting a contact must log a row event");
      assert.equal(companyEvent.rowCount, 1, "inserting a company must log a row event");
      assert.equal(contactEvent.rows[0].entity, "contacts");
      assert.equal(companyEvent.rows[0].entity, "companies");
    } finally {
      // The pool is a singleton - it is closed once per file in after().
    }
  });
});
