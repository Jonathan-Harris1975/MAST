import assert from "node:assert/strict";
import test from "node:test";
import { resolveDeployedRevision } from "../src/scheduler.js";

test("durable MAST release identity accepts an exact commit SHA and normalises case", () => {
  assert.equal(resolveDeployedRevision("A".repeat(40)), "a".repeat(40));
});

test("durable MAST release identity fails closed when the runtime SHA is missing or malformed", () => {
  assert.equal(resolveDeployedRevision(""), null);
  assert.equal(resolveDeployedRevision("main"), null);
  assert.equal(resolveDeployedRevision("a".repeat(39)), null);
});
