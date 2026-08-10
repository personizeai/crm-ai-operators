import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadGuideline } from "../core/lib/governance.js";

// The private gateway has no by-name document route (verified 404 on 0.6.11), so
// guideline loading falls back to the gateway's own LLM-powered doc routing:
// POST /memory/retrieve with the guideline name as the query.
describe("loadGuideline on a backend with no list route", () => {
  const listUnavailable = async () => {
    throw new Error("Gateway GET /context → 404: not_found");
  };

  test("falls back to semantic retrieval when list is unavailable", async () => {
    const ctx = {
      list: listUnavailable,
      retrieve: async (payload: { contextNames?: string[] }) => {
        assert.deepEqual(payload.contextNames, ["icp-definition"]);
        return { data: [{ name: "icp-definition", value: "Mid-market B2B SaaS." }] };
      },
    };

    assert.equal(await loadGuideline("icp-definition", ctx), "Mid-market B2B SaaS.");
  });

  test("an exact name match wins over a higher-ranked neighbour", async () => {
    const ctx = {
      list: listUnavailable,
      retrieve: async () => ({
        data: [
          { name: "icp-definition-old", value: "Stale copy." },
          { name: "icp-definition", value: "The real one." },
        ],
      }),
    };

    assert.equal(await loadGuideline("icp-definition", ctx), "The real one.");
  });

  test("with no exact match it uses the top-ranked document", async () => {
    const ctx = {
      list: listUnavailable,
      retrieve: async () => ({ data: [{ name: "icp", value: "Close enough." }] }),
    };

    assert.equal(await loadGuideline("icp-definition", ctx), "Close enough.");
  });

  test("nothing retrieved stays empty so missingGuidelines can fail the run", async () => {
    const ctx = { list: listUnavailable, retrieve: async () => ({ data: [] }) };
    assert.equal(await loadGuideline("icp-definition", ctx), "");
  });

  test("a working list route is still preferred and skips retrieval entirely", async () => {
    let retrieveCalled = false;
    const ctx = {
      list: async () => ({ data: [{ name: "icp-definition", value: "From the list route." }] }),
      retrieve: async () => {
        retrieveCalled = true;
        return { data: [] };
      },
    };

    assert.equal(await loadGuideline("icp-definition", ctx), "From the list route.");
    assert.equal(retrieveCalled, false);
  });
});
import { missingGuidelines } from "../core/lib/governance.js";

describe("missingGuidelines", () => {
  test("empty string value is missing", () => {
    const result = missingGuidelines({ "icp-definition": "" });
    assert.deepEqual(result, ["icp-definition"]);
  });

  test("non-empty value is not missing", () => {
    const result = missingGuidelines({ "brand-voice": "Be concise and confident." });
    assert.deepEqual(result, []);
  });

  test("mix: returns only the empty ones", () => {
    const result = missingGuidelines({
      "icp-definition": "SaaS companies 50-500 employees...",
      "brand-voice": "",
      "outreach-playbook": "Multi-touch sequence...",
      "reply-handling": "",
    });
    assert.deepEqual(result.sort(), ["brand-voice", "reply-handling"].sort());
  });

  test("all present returns empty array", () => {
    const result = missingGuidelines({
      "icp-definition": "content",
      "brand-voice": "content",
    });
    assert.deepEqual(result, []);
  });

  test("all missing returns all names", () => {
    const result = missingGuidelines({ a: "", b: "", c: "" });
    assert.equal(result.length, 3);
  });

  test("empty object returns empty array", () => {
    const result = missingGuidelines({});
    assert.deepEqual(result, []);
  });
});
