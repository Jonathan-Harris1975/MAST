import assert from "node:assert/strict";
import test from "node:test";
import { fixture, job } from "./comms-monthly-receipt-fixture.js";

test("monthly housekeeping verifies durable completion after losing the POST response, with no replay", async t => {
  const {result, requests, summary, state} = await fixture(t,"complete");
  assert.equal(result.ok,true);
  assert.deepEqual(requests,["POST /comms-hub/maintenance/run","GET /comms-hub/maintenance/status"]);
  assert.equal(summary.housekeepingReceipt.runId,"hkr_synthetic");
  assert.equal(summary.housekeepingReceipt.source,"durable-status-readback");
  assert.equal(summary.housekeepingReceipt.originalHttpStatus,null);
  assert.deepEqual(state.recentResults.find(r => r.job === job.id).housekeepingReceipt, summary.housekeepingReceipt);
});

for (const mode of ["stale","dry","partial","missing","bad-stage","explicit-failure","future","denied"]) {
  test("monthly housekeeping does not falsely accept " + mode, async t => {
    const {result, requests} = await fixture(t,mode);
    assert.equal(result.ok,false);
    assert.equal(requests.filter(r => r.startsWith("POST")).length,1);
    if (mode === "explicit-failure") assert.equal(requests.length,1);
  });
}

for (const mode of ["stalled-headers","stalled-body","running-then-complete","normal"]) {
  test("monthly housekeeping safely handles " + mode, async t => {
    const {result, requests, summary} = await fixture(t,mode);
    assert.equal(result.ok,true);
    assert.equal(requests.filter(r => r.startsWith("POST")).length,1);
    if (mode === "normal") {
      assert.equal(requests.length,1);
      assert.equal(summary.housekeepingReceipt,undefined);
    } else {
      assert.equal(summary.housekeepingReceipt.originalHttpStatus,mode === "stalled-body" ? 200 : null);
      assert.equal(requests.length,mode === "running-then-complete" ? 3 : 2);
    }
  });
}
