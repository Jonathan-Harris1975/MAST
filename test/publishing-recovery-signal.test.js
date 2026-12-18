import test from "node:test";
import assert from "node:assert/strict";
import { publishingRecoverySignal } from "../src/publishing-recovery-signal.js";

const job = { targetPath: "/ops/run/friday-pm", group: "operations" };
const task = { name: "podcast", sessionId: "TT-2026-12-18", reason: "PODCAST_TRANSCRIPT_QA_EXHAUSTED", ok: false, retryable: false };
const operation = { id: "2026-12-18:friday-pm", status: "failed", executionRevision: "a".repeat(40), results: [task] };
const result = { ok: false, operationJob: operation };
test("exact primary and backstop produce one recovery identity, unsafe handoffs never qualify", () => {
  const event = publishingRecoverySignal(job, result);
  assert.equal(event.service, "AIMS");
  assert.equal(event.release_id, operation.executionRevision);
  assert.equal(event.details.operation_id, operation.id);
  assert.deepEqual(publishingRecoverySignal({ ...job, group: "operations-backstop" }, result), event);
  for (const denied of [{ ...operation, executionRevision: "unknown" },
    { ...operation, status: "completed" },
    { ...operation, results: [{ ...task, reason: "PROVIDER_UNKNOWN" }] },
    { ...operation, results: [{ ...task, sessionId: "TT-2026-12-11" }] },
    { ...operation, results: [task, { name: "social", ok: false }] }])
    assert.equal(publishingRecoverySignal(job, { ...result, operationJob: denied }), null);
});
