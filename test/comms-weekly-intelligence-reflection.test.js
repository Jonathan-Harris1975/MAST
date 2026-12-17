import test from "node:test";
import assert from "node:assert/strict";
import { baseJobs } from "../src/jobs.js";
import { evaluateResponsePolicy } from "../src/response-policy.js";

test("weekly intelligence reflection reuses the AIMS daily housekeeping lane", () => {
  const matches = baseJobs.filter((job) => job.id === "comms-hub-weekly-intelligence-reflection");
  assert.equal(matches.length, 1);
  const job = matches[0];
  assert.deepEqual(job.schedule, { type: "weekly", days: ["monday"], time: "06:00", timezone: "Europe/London", catchUpMinutes: 720 });
  assert.equal(job.targetPath, "/comms-hub/maintenance/run");
  assert.deepEqual(job.body, { runType: "daily", dryRun: false });
  assert.equal(job.authEnv, "AIMS_API_KEY");
  assert.deepEqual(job.requiredServices, ["aims"]);
  assert.equal(job.nonBlocking, false);
  assert.equal(job.executionLane, "aims-comms");
  assert.deepEqual(job.responsePolicy.checks.find((check) => check.type === "arrayKeySetEquals").values,
    ["retention_policy_health", "database_janitor", "intelligence_attribution_expiry", "weekly_intelligence_reflection", "telemetry"]);
  assert.ok(job.responsePolicy.checks.some((check) => check.type === "arrayEveryEquals" && check.path === "stages" && check.key === "ok"));
  assert.ok(job.responsePolicy.checks.some((check) => check.type === "weeklyIntelligenceReflection"));
  assert.equal(job.requestRetries, 0);
  assert.equal(job.consumeFailureWindow, true);
});

const job = baseJobs.find((entry) => entry.id === "comms-hub-weekly-intelligence-reflection");
const at = new Date("2026-12-21T06:00:00.000Z");
const names = job.responsePolicy.checks.find((check) => check.type === "arrayKeySetEquals").values;
const reportId = "rfl_0123456789abcdefghjkmnpqrs";
const fixture = (reflection, override = {}) => ({
  ok: true, runType: "daily", permanent: true, dryRun: false, windowKey: "daily:2026-12-21",
  stages: names.map((name) => ({ name, ok: true, ...(name === "weekly_intelligence_reflection" ? reflection : {}) })),
  ...override,
});
const check = (payload, { requireReport = true, clock = at } = {}) => evaluateResponsePolicy({
  checks: job.responsePolicy.checks.map((entry) => entry.type === "weeklyIntelligenceReflection" ? { ...entry, requireReport } : entry),
}, JSON.stringify(payload), { at: clock });
const generated = { generated: true, reused: false, weekKey: "2026-W51", reportId };

test("enabled reflection requires the correct closed week and retained receipt", () => {
  const fresh = check(fixture(generated));
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.observations, [{ type: "weeklyIntelligenceReflection", state: "generated", weekKey: "2026-W51", reportId }]);
  const reused = check(fixture({ ...generated, generated: false, reused: true }));
  assert.equal(reused.ok, true);
  assert.equal(reused.observations[0].state, "reused");
  const previousDaily = fixture(generated, { skipped: true, reason: "window_complete", dryRun: undefined });
  assert.equal(check(previousDaily).observations[0].state, "reused");
  assert.equal(check(previousDaily).ok, true);
  assert.equal(check(fixture({ ...generated, reused: true })).observations[0].state, "reused");
});

test("disabled capture is explicitly distinguished from retained report success", () => {
  for (const reused of [undefined, true]) {
    const disabled = fixture({ generated: false, reason: "ledger_disabled", reused });
    const housekeeping = check(disabled, { requireReport: false });
    assert.equal(housekeeping.ok, true);
    assert.equal(housekeeping.observations[0].state, "ledger_disabled");
    const controlled = check(disabled);
    assert.equal(controlled.ok, false);
    assert.equal(controlled.observations[0].state, "report_required_ledger_disabled");
  }
});

test("reflection validation fails closed for missing, unexpected, dry and malformed outcomes", () => {
  const bad = [
    fixture({ generated: false, reused: false, weekKey: "2026-W51" }),
    fixture({ ...generated, reportId: undefined }),
    fixture({ ...generated, reportId: "not-a-receipt" }),
    fixture({ ...generated, weekKey: "2026-W50" }),
    fixture({ ...generated, generated: false, reused: true, reason: "ledger_disabled" }),
    fixture({ generated: false, reused: true, weekKey: "2026-W51", reportId, reason: "dry_run" }),
    fixture(generated, { dryRun: true, permanent: false, windowKey: "daily:2026-12-21:dry-run" }),
    fixture(generated, { windowKey: "daily:2026-12-20" }),
    fixture(generated, { skipped: true, reason: "disabled" }),
    fixture({ ...generated, ok: false }),
    fixture(generated, { stages: fixture(generated).stages.filter((stage) => stage.name !== "weekly_intelligence_reflection") }),
    fixture(generated, { stages: [...fixture(generated).stages, { name: "weekly_intelligence_reflection", ok: true, ...generated }] }),
  ];
  for (const payload of bad) {
    assert.equal(check(payload).ok, false, JSON.stringify(payload));
    assert.equal(check(payload, { requireReport: false }).ok, false, JSON.stringify(payload));
  }
});

test("closed reporting week handles ISO year rollover and summer London time", () => {
  const january = fixture({ ...generated, weekKey: "2026-W53" }, { windowKey: "daily:2027-01-04" });
  assert.equal(check(january, { clock: new Date("2027-01-04T06:00:00Z") }).ok, true);
  const summer = fixture({ ...generated, weekKey: "2026-W26" }, { windowKey: "daily:2026-06-29" });
  assert.equal(check(summer, { clock: new Date("2026-06-29T05:00:00Z") }).ok, true);
});
