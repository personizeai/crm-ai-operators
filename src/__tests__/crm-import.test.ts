import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { toImportRows, pullCrmRecords, toSaveRecords } from "../adapters/crm-import.js";
import type { CollectionManifest } from "../core/lib/crm-field-map.js";

const contacts: CollectionManifest = {
  slug: "contacts",
  properties: [
    { propertyName: "Email", systemName: "email", type: "text", crmFields: { hubspot: "email" } },
    { propertyName: "First Name", systemName: "first_name", type: "text", crmFields: { hubspot: "firstname" } },
    { propertyName: "Job Title", systemName: "job_title", type: "text", crmFields: { hubspot: "jobtitle" } },
  ],
} as unknown as CollectionManifest;

const companies: CollectionManifest = {
  slug: "companies",
  properties: [
    { propertyName: "Domain", systemName: "domain", type: "text", crmFields: { hubspot: "domain" } },
    { propertyName: "Employee Count", systemName: "employee_count", type: "number", crmFields: { hubspot: "numberofemployees" } },
  ],
} as unknown as CollectionManifest;

describe("toImportRows", () => {
  test("maps HubSpot properties to Personize systemNames keyed by email", () => {
    const rows = toImportRows(
      contacts,
      [{ id: "701", properties: { email: "ada@acme.com", firstname: "Ada", jobtitle: "CTO" } }],
      { crm: "hubspot", entityType: "contact" },
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, "ada@acme.com");
    assert.equal(rows[0].first_name, "Ada");
    assert.equal(rows[0].job_title, "CTO");
  });

  test("carries the native CRM id so write-back can address the record later", () => {
    const rows = toImportRows(contacts, [{ id: "701", properties: { email: "ada@acme.com" } }], {
      crm: "hubspot",
      entityType: "contact",
    });

    assert.equal(rows[0].crm_record_id, "701");
    assert.equal(rows[0].crm_source, "HubSpot");
  });

  test("drops records with no identity value rather than importing them unkeyed", () => {
    const rows = toImportRows(
      contacts,
      [
        { id: "1", properties: { firstname: "NoEmail" } },
        { id: "2", properties: { email: "ada@acme.com" } },
      ],
      { crm: "hubspot", entityType: "contact" },
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].crm_record_id, "2");
  });

  test("keys companies on domain and coerces numeric fields", () => {
    const rows = toImportRows(
      companies,
      [{ id: "9", properties: { domain: "acme.com", numberofemployees: "250" } }],
      { crm: "hubspot", entityType: "company" },
    );

    assert.equal(rows[0].domain, "acme.com");
    assert.equal(rows[0].employee_count, 250);
  });
});

describe("toSaveRecords", () => {
  test("contacts are keyed by email", () => {
    const saves = toSaveRecords([{ email: "ada@acme.com", first_name: "Ada", crm_record_id: "701" }], "contact");

    assert.equal(saves[0].email, "ada@acme.com");
    assert.equal(saves[0].websiteUrl, undefined);
    assert.equal(saves[0].properties.crm_record_id, "701");
  });

  test("companies are keyed by websiteUrl, never by email", () => {
    const saves = toSaveRecords([{ domain: "acme.com", employee_count: 250 }], "company");

    assert.equal(saves[0].websiteUrl, "acme.com");
    assert.equal(saves[0].email, undefined);
    assert.equal(saves[0].properties.employee_count, 250);
  });
});

describe("pullCrmRecords", () => {
  test("follows the HubSpot paging cursor until it runs out", async () => {
    const seen: (string | undefined)[] = [];
    const pages: Record<string, any> = {
      start: { results: [{ id: "1", properties: {} }], paging: { next: { after: "cur2" } } },
      cur2: { results: [{ id: "2", properties: {} }] },
    };
    const request = async (query: Record<string, unknown>) => {
      const after = query.after as string | undefined;
      seen.push(after);
      return pages[after ?? "start"];
    };

    const records = await pullCrmRecords(
      { crm: "hubspot", objectPath: "/crm/v3/objects/contacts", fields: ["email"] },
      { request },
    );

    assert.deepEqual(seen, [undefined, "cur2"]);
    assert.deepEqual(records.map((r) => r.id), ["1", "2"]);
  });

  test("stops at maxRecords instead of draining the whole portal", async () => {
    const request = async () => ({
      results: [{ id: "a", properties: {} }, { id: "b", properties: {} }],
      paging: { next: { after: "more" } },
    });

    const records = await pullCrmRecords(
      { crm: "hubspot", objectPath: "/crm/v3/objects/contacts", fields: ["email"], maxRecords: 3 },
      { request },
    );

    assert.equal(records.length, 3);
  });

  test("requests the manifest-derived fields", async () => {
    let captured: any;
    const request = async (query: Record<string, unknown>) => {
      captured = query;
      return { results: [] };
    };

    await pullCrmRecords(
      { crm: "hubspot", objectPath: "/crm/v3/objects/contacts", fields: ["email", "jobtitle"] },
      { request },
    );

    assert.deepEqual(captured.properties, ["email", "jobtitle"]);
  });
});
