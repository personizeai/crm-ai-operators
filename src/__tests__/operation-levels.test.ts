import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { levelOf, type OperationEntry } from "../core/operations/types.js";
import { OPERATIONS, OPERATION_NAMES, supersededBy } from "../core/operations/registry.js";

function entry(over: Partial<OperationEntry>): OperationEntry {
  return {
    name: "test.op",
    mode: "operation",
    description: "test",
    run: async () => ({ ok: true, runId: "r", operation: "test.op", dryRun: true, summary: "" }),
    ...over,
  } as OperationEntry;
}

describe("levelOf", () => {
  test("defaults to 1 when the field is absent", () => {
    assert.equal(levelOf(entry({})), 1);
  });

  test("returns the declared level", () => {
    assert.equal(levelOf(entry({ level: 3 })), 3);
  });
});

describe("registry level invariants", () => {
  // Drift guard for THIS phase: nothing existing may change level.
  // When the first level-2 operation ships (ingest.corpus), narrow this to an
  // allow-list of known higher-level operations rather than deleting it.
  test("every existing operation is level 1 — no silent upgrades", () => {
    for (const name of OPERATION_NAMES) {
      assert.equal(levelOf(OPERATIONS[name]), 1, `${name} changed level`);
    }
  });

  test("every supersedes target names a real operation", () => {
    for (const name of OPERATION_NAMES) {
      for (const target of OPERATIONS[name].supersedes ?? []) {
        assert.ok(OPERATIONS[target], `${name} supersedes unknown operation ${target}`);
      }
    }
  });

  test("an operation never supersedes itself", () => {
    for (const name of OPERATION_NAMES) {
      assert.ok(!(OPERATIONS[name].supersedes ?? []).includes(name), `${name} supersedes itself`);
    }
  });
});

describe("supersededBy", () => {
  test("returns an empty array when nothing supersedes the operation", () => {
    assert.deepEqual(supersededBy("setup.apply"), []);
  });

  test("returns an empty array for an unknown operation", () => {
    assert.deepEqual(supersededBy("does.not-exist"), []);
  });
});
