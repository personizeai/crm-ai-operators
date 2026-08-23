import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { unwrapProperties } from "../core/lib/recall.js";

describe("unwrapProperties", () => {
  test("unwraps a { Result } wrapper to its plain value", () => {
    assert.deepEqual(unwrapProperties({ ai_score: { Result: 88 } }), { ai_score: 88 });
  });

  test("flattens a { History } wrapper's Value entries", () => {
    assert.deepEqual(
      unwrapProperties({ tags: { History: [{ Value: ["a", "b"] }, { Value: ["c"] }] } }),
      { tags: ["a", "b", "c"] },
    );
  });

  test("passes plain scalar values through unchanged", () => {
    assert.deepEqual(unwrapProperties({ email: "a@b.com", ai_score: 88 }), { email: "a@b.com", ai_score: 88 });
  });

  test("handles a missing/undefined properties bag", () => {
    assert.deepEqual(unwrapProperties(undefined as any), {});
  });
});
