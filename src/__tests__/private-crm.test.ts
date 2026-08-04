import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS, isOperationAvailable, unavailableOperations } from "../core/operations/registry.js";
import { createGatewayClient } from "../core/lib/gateway-client.js";
import { resolveCrmTransport, directCrmRequest, routeCrmRequest } from "../adapters/crm-direct.js";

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
  test("hosted keeps using the Personize passthrough", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: true, token: undefined });
    assert.equal(t, "passthrough");
  });

  test("private with a configured token uses the direct client", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: false, token: "pat-na1-xxx" });
    assert.equal(t, "direct");
  });

  test("a configured token never overrides the passthrough when it is available", () => {
    const t = resolveCrmTransport({ crm: "hubspot", passthroughAvailable: true, token: "pat-na1-xxx" });
    assert.equal(t, "passthrough");
  });

  test("private with no token fails with the env var the operator must set", () => {
    assert.throws(
      () => resolveCrmTransport({ crm: "hubspot", passthroughAvailable: false, token: undefined }),
      /HUBSPOT_PRIVATE_APP_TOKEN/,
    );
  });
});

describe("direct HubSpot client", () => {
  const base = { crm: "hubspot" as const, token: "pat-na1-secret" };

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

  test("salesforce is refused in private mode rather than silently skipped", async () => {
    await assert.rejects(
      () => directCrmRequest({ crm: "salesforce", token: "t", method: "GET", path: "/services/data/v60.0/sobjects" }),
      /salesforce/i,
    );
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
        token: "pat-na1-xxx",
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
        token: "pat-na1-xxx",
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
