import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS, isOperationAvailable, unavailableOperations } from "../core/operations/registry.js";
import { createGatewayClient } from "../core/lib/gateway-client.js";
import {
  resolveCrmTransport,
  directCrmRequest,
  routeCrmRequest,
  resolveDirectCredentials,
  salesforceAccessToken,
} from "../adapters/crm-direct.js";

/** Swap globalThis.fetch for the duration of one assertion. */
async function withFetch<T>(fake: (url: string, init: any) => Promise<any>, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  (globalThis as any).fetch = fake;
  try {
    return await fn();
  } finally {
    (globalThis as any).fetch = original;
  }
}

// Personize Private ships without CRM connectors (hosted-only by design), so the
// managed-sync operations must be refused up front on the gateway rather than
// throwing from deep inside the SDK adapter at run time.
describe("managed-sync capability gating", () => {
  const allTrue = () => true;
  const noManagedSync = (cap: string) => cap !== "managedSync";

  test("crm.sync-core is unavailable without managedSync", () => {
    const op = OPERATIONS["crm.sync-core"];
    assert.ok(op);
    assert.equal(isOperationAvailable(op, allTrue), true);
    assert.equal(isOperationAvailable(op, noManagedSync), false);
  });

  test("every crm.sync-* operation is gated on managedSync", () => {
    const gated = unavailableOperations(noManagedSync);
    assert.deepEqual(gated, ["crm.sync-core", "crm.sync-out", "crm.sync-schedule"]);
  });
});

// A governance lookup that fails at the transport layer must not be reported as
// "this org has no guidelines" — that silently runs every governed operation
// ungoverned, which is worse than failing the run.
describe("governance failures are loud", () => {
  const client = () => createGatewayClient({ baseUrl: "http://gw.local", apiKey: "k" });

  test("context.list throws when the gateway errors", async () => {
    const failing = async () => ({ ok: false, status: 500, text: async () => "boom" }) as any;
    await withFetch(failing, async () => {
      await assert.rejects(() => client().context.list({ type: "guideline" }), /500/);
    });
  });

  test("context.retrieve throws when the gateway errors", async () => {
    const failing = async () => ({ ok: false, status: 503, text: async () => "down" }) as any;
    await withFetch(failing, async () => {
      await assert.rejects(() => client().context.retrieve({ contextNames: ["icp-definition"] }), /503/);
    });
  });

  // Captured from a live 0.6.11 gateway: a recordless /memory/retrieve returns the
  // unified envelope, in which `documents` is an OBJECT with must/supplementary
  // arrays — not the flat array the shim originally assumed. Reading it as an
  // array yields zero guidelines on a perfectly healthy 200.
  test("context.retrieve reads the unified envelope's documents object", async () => {
    const unified = async () =>
      ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            record: { id: "unresolved", type: "unknown", resolutionState: "unresolved" },
            memories: { tier1: [], coverage: { tier1: 0 } },
            documents: {
              must: [{ name: "icp-definition", content: "Our ICP is mid-market B2B SaaS." }],
              supplementary: [{ name: "brand-voice", content: "Warm, direct, no hype." }],
              relatedNotIncluded: [],
            },
            graph: { neighbors: [] },
          }),
      }) as any;

    await withFetch(unified, async () => {
      const res = await client().context.retrieve({ contextNames: ["icp-definition"] });
      const values = res.data.map((d: { value: string }) => d.value);
      assert.deepEqual(values, ["Our ICP is mid-market B2B SaaS.", "Warm, direct, no hype."]);
    });
  });

  test("an org with genuinely no guidelines still reads as an empty list", async () => {
    const empty = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) }) as any;
    await withFetch(empty, async () => {
      const res = await client().context.list({ type: "guideline" });
      assert.deepEqual(res.data, []);
    });
  });
});

// Private mode has no Personize-brokered CRM passthrough, so CRM calls fall back
// to a customer-keyed direct client. The transport choice is a pure decision so
// it can be asserted without touching process.env.
describe("CRM transport selection", () => {
  const HS = { kind: "hubspot", token: "pat-na1-xxx" } as const;

  test("hosted keeps using the Personize passthrough", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: true, credentials: undefined });
    assert.equal(t, "passthrough");
  });

  test("private with a configured token uses the direct client", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: false, credentials: HS });
    assert.equal(t, "direct");
  });

  test("a configured token never overrides the passthrough when it is available", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: true, credentials: HS });
    assert.equal(t, "passthrough");
  });

  test("private with no token fails with the env var the operator must set", () => {
    assert.throws(
      () => resolveCrmTransport({ crm: "hubspot", passthroughAvailable: false, credentials: undefined }),
      /HUBSPOT_PRIVATE_APP_TOKEN/,
    );
  });
});

describe("direct HubSpot client", () => {
  const base = { crm: "hubspot" as const, credentials: { kind: "hubspot", token: "pat-na1-secret" } as const };

  test("GET hits the HubSpot API with a bearer token and returns the passthrough result shape", async () => {
    let seen: { url?: string; init?: any } = {};
    const fake = async (url: string, init: any) => {
      seen = { url, init };
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-type", "application/json"]]),
        text: async () => JSON.stringify({ results: [{ id: "1" }] }),
      } as any;
    };
    const res = await withFetch(fake, () =>
      directCrmRequest<{ results: { id: string }[] }>({
        ...base,
        method: "GET",
        path: "/crm/v3/objects/contacts",
        query: { limit: 2 },
      }),
    );

    assert.equal(seen.url, "https://api.hubapi.com/crm/v3/objects/contacts?limit=2");
    assert.equal(seen.init.headers.Authorization, "Bearer pat-na1-secret");
    assert.equal(res.status, 200);
    assert.equal(res.body.results[0].id, "1");
    assert.equal(res.meta.provider, "hubspot");
  });

  test("PATCH sends a JSON body", async () => {
    let seen: any;
    const fake = async (_url: string, init: any) => {
      seen = init;
      return { ok: true, status: 200, headers: new Map(), text: async () => "{}" } as any;
    };
    await withFetch(fake, () =>
      directCrmRequest({
        ...base,
        method: "PATCH",
        path: "/crm/v3/objects/contacts/42",
        body: { properties: { personize_ai_score: "88" } },
      }),
    );

    assert.equal(seen.method, "PATCH");
    assert.equal(seen.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(seen.body), { properties: { personize_ai_score: "88" } });
  });

  test("a HubSpot error surfaces the status and does not leak the token", async () => {
    const fake = async () =>
      ({ ok: false, status: 429, headers: new Map(), text: async () => "rate limited" }) as any;
    await withFetch(fake, async () => {
      await assert.rejects(
        () => directCrmRequest({ ...base, method: "GET", path: "/crm/v3/objects/contacts" }),
        (err: Error) => {
          assert.match(err.message, /429/);
          assert.doesNotMatch(err.message, /pat-na1-secret/);
          return true;
        },
      );
    });
  });

  test("an unknown provider is refused rather than silently skipped", async () => {
    await assert.rejects(
      () =>
        directCrmRequest({
          crm: "pipedrive",
          credentials: { kind: "hubspot", token: "t" },
          method: "GET",
          path: "/v1/persons",
        }),
      /pipedrive/i,
    );
  });
});

describe("direct Salesforce client", () => {
  const creds = {
    kind: "salesforce" as const,
    instanceUrl: "https://acme.my.salesforce.com",
    accessToken: "sf-static",
  };

  test("requests go to the org's own instance host", async () => {
    let seen: { url?: string; init?: any } = {};
    const fake = async (url: string, init: any) => {
      seen = { url, init };
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ Id: "003" }) } as any;
    };

    const res = await withFetch(fake, () =>
      directCrmRequest<{ Id: string }>({
        crm: "salesforce",
        credentials: creds,
        method: "GET",
        path: "/services/data/v60.0/sobjects/Contact/003",
      }),
    );

    assert.equal(seen.url, "https://acme.my.salesforce.com/services/data/v60.0/sobjects/Contact/003");
    assert.equal(seen.init.headers.Authorization, "Bearer sf-static");
    assert.equal(res.meta.provider, "salesforce");
    assert.equal(res.body.Id, "003");
  });

  test("an expired session is re-minted once and the request retried", async () => {
    const clientCreds = {
      kind: "salesforce" as const,
      instanceUrl: "https://acme.my.salesforce.com",
      clientId: "id",
      clientSecret: "secret",
    };
    const calls: string[] = [];
    let issued = 0;
    const fake = async (url: string) => {
      calls.push(url);
      if (url.endsWith("/services/oauth2/token")) {
        issued++;
        return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: `tok${issued}` }) } as any;
      }
      // First data call rejects the cached session, second succeeds.
      const dataCalls = calls.filter((c) => !c.endsWith("/services/oauth2/token")).length;
      if (dataCalls === 1) return { ok: false, status: 401, headers: new Map(), text: async () => "expired" } as any;
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ ok: true }) } as any;
    };

    const res = await withFetch(fake, () =>
      directCrmRequest<{ ok: boolean }>({
        crm: "salesforce",
        credentials: clientCreds,
        method: "GET",
        path: "/services/data/v60.0/sobjects/Account/001",
      }),
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(issued, 2, "should mint a fresh token after the 401");
  });

  test("a Salesforce error does not leak the session token", async () => {
    const fake = async () =>
      ({ ok: false, status: 400, headers: new Map(), text: async () => "MALFORMED_QUERY" }) as any;
    await withFetch(fake, async () => {
      await assert.rejects(
        () =>
          directCrmRequest({
            crm: "salesforce",
            credentials: creds,
            method: "GET",
            path: "/services/data/v60.0/query",
          }),
        (err: Error) => {
          assert.match(err.message, /400/);
          assert.doesNotMatch(err.message, /sf-static/);
          return true;
        },
      );
    });
  });
});

// Gateway 0.6.12 accepts properties-only saves (no `content`), but it still
// reports success:false when it stored the row and could not embed it. persist.ts
// treats a resolved upsert as "written", so the shim must not fabricate success.
describe("memory.upsert honours the gateway's own verdict", () => {
  const client = () => createGatewayClient({ baseUrl: "http://gw.local", apiKey: "k" });
  const item = { type: "contact", email: "ada@acme.com", properties: { ai_score: 73 } };

  test("a save the gateway reports as failed is surfaced, not swallowed", async () => {
    const failed = async () =>
      ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: false,
            recordId: "REC#abc",
            propertiesExtracted: 2,
            errors: ["embedding_failed: stored the memory but could not embed it"],
          }),
      }) as any;

    await withFetch(failed, async () => {
      await assert.rejects(() => client().memory.upsert(item), /embedding_failed/);
    });
  });

  test("a clean save resolves", async () => {
    const okSave = async () =>
      ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, recordId: "REC#abc" }) }) as any;
    await withFetch(okSave, async () => {
      const res = await client().memory.upsert(item);
      assert.equal(res.success, true);
    });
  });

  test("a response without a success field is not treated as a failure", async () => {
    const legacy = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ recordId: "REC#abc" }) }) as any;
    await withFetch(legacy, async () => {
      const res = await client().memory.upsert(item);
      assert.equal(res.success, true);
    });
  });
});

describe("resolveDirectCredentials", () => {
  test("HubSpot needs only its private-app token", () => {
    const creds = resolveDirectCredentials("hubspot", { HUBSPOT_PRIVATE_APP_TOKEN: "pat-na1-x" });
    assert.deepEqual(creds, { kind: "hubspot", token: "pat-na1-x" });
    assert.equal(resolveDirectCredentials("hubspot", {}), undefined);
  });

  test("Salesforce takes a connected app's client credentials", () => {
    const creds = resolveDirectCredentials("salesforce", {
      SALESFORCE_INSTANCE_URL: "https://acme.my.salesforce.com",
      SALESFORCE_CLIENT_ID: "id",
      SALESFORCE_CLIENT_SECRET: "secret",
    });
    assert.deepEqual(creds, {
      kind: "salesforce",
      instanceUrl: "https://acme.my.salesforce.com",
      clientId: "id",
      clientSecret: "secret",
    });
  });

  test("Salesforce also accepts a pre-issued access token", () => {
    const creds = resolveDirectCredentials("salesforce", {
      SALESFORCE_INSTANCE_URL: "https://acme.my.salesforce.com",
      SALESFORCE_ACCESS_TOKEN: "00D...",
    });
    assert.equal((creds as any)?.accessToken, "00D...");
  });

  test("a trailing slash on the instance URL does not produce a double slash later", () => {
    const creds = resolveDirectCredentials("salesforce", {
      SALESFORCE_INSTANCE_URL: "https://acme.my.salesforce.com/",
      SALESFORCE_ACCESS_TOKEN: "t",
    });
    assert.equal((creds as any)?.instanceUrl, "https://acme.my.salesforce.com");
  });

  test("an instance URL with no way to authenticate is not usable credentials", () => {
    assert.equal(
      resolveDirectCredentials("salesforce", { SALESFORCE_INSTANCE_URL: "https://acme.my.salesforce.com" }),
      undefined,
    );
  });

  test("credentials with no instance URL are not usable either", () => {
    assert.equal(resolveDirectCredentials("salesforce", { SALESFORCE_ACCESS_TOKEN: "t" }), undefined);
  });
});

describe("salesforceAccessToken", () => {
  const withCreds = {
    kind: "salesforce" as const,
    instanceUrl: "https://acme.my.salesforce.com",
    clientId: "id",
    clientSecret: "secret",
  };

  test("a pre-issued token is used as-is, with no token call", async () => {
    let called = false;
    const fake = async () => {
      called = true;
      return { ok: true, status: 200, text: async () => "{}" } as any;
    };
    const token = await withFetch(fake, () =>
      salesforceAccessToken({ kind: "salesforce", instanceUrl: "https://acme.my.salesforce.com", accessToken: "static" }),
    );
    assert.equal(token, "static");
    assert.equal(called, false);
  });

  test("client credentials are exchanged at the org's token endpoint", async () => {
    let seen: { url?: string; body?: string } = {};
    const fake = async (url: string, init: any) => {
      seen = { url, body: String(init.body) };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "fresh-token", issued_at: "0" }),
      } as any;
    };

    const token = await withFetch(fake, () => salesforceAccessToken(withCreds, { forceRefresh: true }));

    assert.equal(token, "fresh-token");
    assert.equal(seen.url, "https://acme.my.salesforce.com/services/oauth2/token");
    assert.match(seen.body!, /grant_type=client_credentials/);
    assert.match(seen.body!, /client_id=id/);
  });

  test("a rejected token exchange surfaces Salesforce's error, not a bare 400", async () => {
    const fake = async () =>
      ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: "invalid_client", error_description: "bad secret" }),
      }) as any;

    await withFetch(fake, async () => {
      await assert.rejects(() => salesforceAccessToken(withCreds, { forceRefresh: true }), /invalid_client|bad secret/);
    });
  });
});

describe("routeCrmRequest", () => {
  const request = { crm: "hubspot" as const, method: "GET" as const, path: "/crm/v3/objects/contacts" };

  test("hosted calls the Personize passthrough and never touches the provider directly", async () => {
    let passthroughCalls = 0;
    const sentinel = { status: 200, headers: {}, body: { via: "personize" }, meta: {} } as any;
    let fetched = false;
    const fake = async () => {
      fetched = true;
      return { ok: true, status: 200, headers: new Map(), text: async () => "{}" } as any;
    };

    const res = await withFetch(fake, () =>
      routeCrmRequest(request, {
        passthroughAvailable: true,
        credentials: { kind: "hubspot", token: "pat-na1-xxx" },
        viaPassthrough: async () => {
          passthroughCalls++;
          return sentinel;
        },
      }),
    );

    assert.equal(passthroughCalls, 1);
    assert.equal(fetched, false);
    assert.deepEqual(res.body, { via: "personize" });
  });

  test("private calls the provider directly and never the passthrough", async () => {
    let passthroughCalls = 0;
    const fake = async () =>
      ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ via: "direct" }) }) as any;

    const res = await withFetch(fake, () =>
      routeCrmRequest(request, {
        passthroughAvailable: false,
        credentials: { kind: "hubspot", token: "pat-na1-xxx" },
        viaPassthrough: async () => {
          passthroughCalls++;
          return {} as any;
        },
      }),
    );

    assert.equal(passthroughCalls, 0);
    assert.deepEqual(res.body, { via: "direct" });
  });
});
