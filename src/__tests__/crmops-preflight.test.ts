import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { checkGatewayVersion, MIN_GATEWAY_VERSION } from "../adapters/crmops/preflight.js";

describe("crmops preflight", () => {
  test("the floor is the version that made property writes model-free", () => {
    assert.equal(MIN_GATEWAY_VERSION, "0.6.14");
  });

  test("older gateways are refused with the reason, not a generic error", () => {
    const res = checkGatewayVersion("0.6.11");
    assert.equal(res.ok, false);
    assert.match(res.message!, /0\.6\.14/);
    assert.match(res.message!, /propert/i);
  });

  test("the floor and anything newer passes", () => {
    assert.equal(checkGatewayVersion("0.6.14").ok, true);
    assert.equal(checkGatewayVersion("0.7.0").ok, true);
    assert.equal(checkGatewayVersion("1.0.0").ok, true);
  });

  test("comparison is numeric, not lexicographic", () => {
    assert.equal(checkGatewayVersion("0.6.9").ok, false, "0.6.9 < 0.6.14 numerically");
    assert.equal(checkGatewayVersion("0.10.0").ok, true, "0.10 > 0.6 numerically");
  });

  test("an unreadable version warns rather than blocking", () => {
    const res = checkGatewayVersion("unknown");
    assert.equal(res.ok, true);
    assert.match(res.message!, /could not/i);
  });
});
