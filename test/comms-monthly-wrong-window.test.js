import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./comms-monthly-receipt-fixture.js";

test("monthly housekeeping does not falsely accept wrong-month", async t => {
  const {result, requests} = await fixture(t,"wrong-month");
  assert.equal(result.ok,false);
  assert.equal(requests.filter(r => r.startsWith("POST")).length,1);
});
