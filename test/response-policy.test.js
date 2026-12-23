import test from "node:test";
import assert from "node:assert/strict";
import { evaluateResponsePolicy } from "../src/response-policy.js";

test("equals and oneOf response checks detect degraded JSON returned with HTTP 200", () => {
  assert.equal(evaluateResponsePolicy({ checks: [{ type: "equals", path: "ready", value: true }] }, '{"ready":true}').ok, true);
  const degraded = evaluateResponsePolicy({ checks: [{ type: "oneOf", path: "overall_status", values: ["healthy"] }] }, '{"overall_status":"degraded"}');
  assert.equal(degraded.ok, false);
  assert.equal(degraded.failures[0].actual, "degraded");
});

test("arrayEveryEquals fails when any provider is unhealthy", () => {
  const result = evaluateResponsePolicy({ checks: [{ type: "arrayEveryEquals", path: "providers", key: "ok", value: true }] }, '{"providers":[{"ok":true},{"ok":false}]}');
  assert.equal(result.ok, false);
});

test("fieldsEqual flags a partial monthly report", () => {
  const full = evaluateResponsePolicy({ checks: [{ type: "fieldsEqual", leftPath: "sections_ok", rightPath: "sections_total" }] }, '{"sections_ok":12,"sections_total":12}');
  const partial = evaluateResponsePolicy({ checks: [{ type: "fieldsEqual", leftPath: "sections_ok", rightPath: "sections_total" }] }, '{"sections_ok":10,"sections_total":12}');
  assert.equal(full.ok, true);
  assert.equal(partial.ok, false);
});

test("invalid JSON fails closed when a response policy is configured", () => {
  const result = evaluateResponsePolicy({ checks: [{ type: "equals", path: "ok", value: true }] }, '<html>nope</html>');
  assert.equal(result.ok, false);
  assert.equal(result.failures[0].type, "invalid-json");
});


test("monthly review persistence checks fail closed", () => {
  const policy = {
    checks: [
      { type: "fieldsEqual", leftPath: "sections_ok", rightPath: "sections_total" },
      { type: "equals", path: "r2_object.ok", value: true },
      { type: "equals", path: "d1_index.ok", value: true },
    ],
  };
  const healthy = evaluateResponsePolicy(policy, '{"sections_ok":11,"sections_total":11,"r2_object":{"ok":true},"d1_index":{"ok":true}}');
  const archiveFailed = evaluateResponsePolicy(policy, '{"sections_ok":11,"sections_total":11,"r2_object":{"ok":false},"d1_index":{"ok":true}}');
  const indexFailed = evaluateResponsePolicy(policy, '{"sections_ok":11,"sections_total":11,"r2_object":{"ok":true},"d1_index":{"ok":false}}');
  assert.equal(healthy.ok, true);
  assert.equal(archiveFailed.ok, false);
  assert.equal(indexFailed.ok, false);
});


test("arrayKeySetEquals requires the exact governed repository catalogue", () => {
  const policy = {
    checks: [{
      type: "arrayKeySetEquals",
      path: "results",
      key: "repository_id",
      values: ["HIVE", "HIVE-UI", "AIMS", "AIMS-UI", "RAMS", "MAST", "IRS", "Website"],
    }],
  };
  const complete = evaluateResponsePolicy(policy, JSON.stringify({
    results: [
      { repository_id: "Website" }, { repository_id: "IRS" }, { repository_id: "MAST" }, { repository_id: "RAMS" },
      { repository_id: "AIMS-UI" }, { repository_id: "AIMS" }, { repository_id: "HIVE-UI" }, { repository_id: "HIVE" },
    ],
  }));
  const missing = evaluateResponsePolicy(policy, JSON.stringify({
    results: [
      { repository_id: "HIVE" }, { repository_id: "HIVE-UI" }, { repository_id: "AIMS" }, { repository_id: "AIMS-UI" },
      { repository_id: "RAMS" }, { repository_id: "MAST" }, { repository_id: "IRS" },
    ],
  }));
  const duplicate = evaluateResponsePolicy(policy, JSON.stringify({
    results: [
      { repository_id: "HIVE" }, { repository_id: "HIVE-UI" }, { repository_id: "AIMS" }, { repository_id: "AIMS-UI" },
      { repository_id: "RAMS" }, { repository_id: "MAST" }, { repository_id: "IRS" }, { repository_id: "IRS" },
    ],
  }));
  assert.equal(complete.ok, true);
  assert.equal(missing.ok, false);
  assert.equal(duplicate.ok, false);
});


test("optional mini-series accepts only an explicit evidence-backed no-work outcome", () => {
  const policy = { checks: [{
    type: "optionalEditorialNoWork",
    path: "result",
    lane: "weekly-mini-series",
    outcome: "no-suitable-topic",
    reasons: ["research-panel-skip", "research-threshold-not-met", "mini-series-no-suitable-topic"],
  }] };
  const noWork = {
    ok: false,
    confirmed: false,
    skipped: true,
    lane: "weekly-mini-series",
    outcome: "no-suitable-topic",
    reason: "research-panel-skip",
    scheduledCount: 0,
    researchAttempts: [{ kind: "evergreen", sourceCount: 4 }],
    posts: [],
  };
  const evaluate = (result) => evaluateResponsePolicy(policy, JSON.stringify({ result }));
  assert.equal(evaluate({ ...noWork }).ok, true);
  assert.equal(evaluate({ ok: true, confirmed: true, scheduledCount: 3, posts: [{ id: "part-1" }] }).ok, true);
  assert.equal(evaluate({ ...noWork, outcome: "search-unavailable" }).ok, false);
  assert.equal(evaluate({ ...noWork, scheduledCount: 1 }).ok, false);
  assert.equal(evaluate({ ...noWork, researchAttempts: [] }).ok, false);
  assert.equal(evaluate({ ...noWork, reason: "provider-timeout" }).ok, false);
});
