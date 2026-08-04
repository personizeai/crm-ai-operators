import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  toImportRows,
  pullCrmRecords,
  toSaveRecords,
  buildSoql,
  pullSalesforceRecords,
} from "../adapters/crm-import.js";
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

const sfCompanies: CollectionManifest = {
  slug: "companies",
  properties: [
    { propertyName: "Domain", systemName: "domain", type: "text", crmFields: { salesforce: "Website" } },
    { propertyName: "Company Name", systemName: "company_name", type: "text", crmFields: { salesforce: "Name" } },
  ],
} as unknown as CollectionManifest;

const sfContacts: CollectionManifest = {
  slug: "contacts",
  properties: [
    { propertyName: "Email", systemName: "email", type: "text", crmFields: { salesforce: "Email" } },
  ],
} as unknown as CollectionManifest;

describe("Salesforce row mapping", () => {
  test("an Account Website becomes the same bare domain HubSpot would key on", () => {
    const rows = toImportRows(
      sfCompanies,
      [{ id: "001", properties: { Website: "https://www.acme.com/pricing", Name: "Acme" } }],
      { crm: "salesforce", entityType: "company" },
    );

    assert.equal(rows[0].domain, "acme.com");
    assert.equal(rows[0].crm_source, "Salesforce");
  });

  test("Lead vs Contact is recorded so write-back can route back to the right object", () => {
    const rows = toImportRows(sfContacts, [{ id: "00Q", properties: { Email: "ada@acme.com" } }], {
      crm: "salesforce",
      entityType: "contact",
      extra: { crm_object_type: "Lead" },
    });

    assert.equal(rows[0].crm_object_type, "Lead");
    assert.equal(rows[0].crm_record_id, "00Q");
  });
});

describe("buildSoql", () => {
  test("always selects Id alongside the manifest fields", () => {
    const soql = buildSoql("Contact", ["Email", "Title"]);
    assert.equal(soql, "SELECT Id, Email, Title FROM Contact");
  });

  test("does not select Id twice when the manifest already asks for it", () => {
    assert.equal(buildSoql("Account", ["Id", "Name"]), "SELECT Id, Name FROM Account");
  });

  test("applies a record cap as a LIMIT so the query is bounded server-side", () => {
    assert.equal(buildSoql("Contact", ["Email"], 50), "SELECT Id, Email FROM Contact LIMIT 50");
  });
});

describe("pullSalesforceRecords", () => {
  test("follows nextRecordsUrl and strips Salesforce's attributes envelope", async () => {
    const query = async () => ({
      records: [{ attributes: { type: "Contact" }, Id: "003a", Email: "ada@acme.com" }],
      done: false,
      nextRecordsUrl: "/services/data/v60.0/query/01g-2000",
    });
    const seenMore: string[] = [];
    const queryMore = async (url: string) => {
      seenMore.push(url);
      return { records: [{ attributes: { type: "Contact" }, Id: "003b" }], done: true };
    };

    const records = await pullSalesforceRecords({ object: "Contact", fields: ["Email"] }, { query, queryMore });

    assert.deepEqual(seenMore, ["/services/data/v60.0/query/01g-2000"]);
    assert.deepEqual(records.map((r) => r.id), ["003a", "003b"]);
    assert.equal(records[0].properties.attributes, undefined);
    assert.equal(records[0].properties.Email, "ada@acme.com");
  });

  test("stops at maxRecords instead of draining every page", async () => {
    const query = async () => ({
      records: [{ Id: "1" }, { Id: "2" }, { Id: "3" }],
      done: false,
      nextRecordsUrl: "/more",
    });
    const queryMore = async () => ({ records: [{ Id: "4" }], done: true });

    const records = await pullSalesforceRecords(
      { object: "Contact", fields: ["Email"], maxRecords: 2 },
      { query, queryMore },
    );

    assert.equal(records.length, 2);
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
