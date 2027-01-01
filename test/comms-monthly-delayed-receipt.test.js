import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./comms-monthly-receipt-fixture.js";

test("monthly housekeeping reconciles exact completion beyond the old 12-second readback window", async t => {
  const started = Date.now();
  const { result, requests, summary } = await fixture(t, "delayed-complete");
  assert.ok(Date.now() - started >= 12_000);
  assert.equal(result.ok, true);
  assert.equal(requests.filter(r => r.startsWith("POST")).length, 1);
  assert.equal(requests.filter(r => r.startsWith("GET")).length, 4);
  assert.equal(summary.housekeepingReceipt.source, "durable-status-readback");
  assert.equal(summary.housekeepingReceipt.runId, "hkr_synthetic");
});

test("monthly housekeeping holds a delayed terminal receipt with an incomplete stage and never replays", async t => {
  const started = Date.now();
  const { result, requests, summary } = await fixture(t, "delayed-bad-stage");
  assert.ok(Date.now() - started >= 12_000);
  assert.equal(result.ok, false);
  assert.equal(requests.filter(r => r.startsWith("POST")).length, 1);
  assert.equal(requests.filter(r => r.startsWith("GET")).length, 4);
  assert.equal(summary.housekeepingReceipt, undefined);
});
