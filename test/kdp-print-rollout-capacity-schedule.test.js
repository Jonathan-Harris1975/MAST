import test from "node:test";
import assert from "node:assert/strict";
import { baseJobs } from "../src/jobs.js";
import { buildRunKey, jobScheduleDue } from "../src/scheduler.js";

test("live print production dispatches the AIMS publishing worker Monday–Thursday", () => {
  const job = baseJobs.find(item => item.id === "kdp-print-production");
  assert.ok(job);
  assert.equal(job.group, "kdp");
  assert.equal(job.schedule.type, "weekly");
  assert.deepEqual(job.schedule.days, ["monday", "tuesday", "wednesday", "thursday"]);
  assert.equal(job.schedule.time, "16:10");
  assert.equal(job.schedule.catchUpMinutes, 40);
  assert.equal(job.consumeFailureWindow, true, "Never replay a failed KDP print POST in the same window");
  assert.equal(job.schedule.timezone, "Europe/London");
  assert.equal(job.targetPath, "/kdp/print/production/run");
  assert.equal(job.authEnv, "AIMS_API_KEY");
  assert.equal(job.requestRetries, 0);
  assert.equal(job.asyncStatus.statusPath, "/kdp/jobs/print-production/{id}");
  assert.deepEqual(job.asyncStatus.terminalResponsePolicy.checks.map(({ path, value, values }) => values ? ({ path, values }) : ({ path, value })), [
    { path: "result.ok", value: true },
    { path: "result.schemaVersion", value: 1 },
    { path: "result.capacity.weeklyLimitPerFormat", values: [1, 2] },
    { path: "result.maxBooksPerRun", value: 3 },
    { path: "result.quotaUsageAfter.weeklyLimitPerFormat", value: 2 },
    { path: "result.externalWeeklyLimitDetected", value: false },
  ]);
  assert.ok(!baseJobs.some(item => item.id === "kdp-print-rollout-capacity-plan"),
    "Capacity planning must not be mistaken for an additional print production run.");
});

test("print can recover after the heavy lane clears without reopening an admitted slot", () => {
  const print = baseJobs.find(item => item.id === "kdp-print-production");
  const scheduled = new Date("2026-12-09T16:10:00Z");
  const laneReleased = new Date("2026-12-09T16:36:12Z");
  const lastRunKeys = { [print.id]: buildRunKey(print, scheduled) };
  assert.equal(buildRunKey(print, laneReleased), lastRunKeys[print.id]);
  assert.equal(jobScheduleDue(print, laneReleased, {}), true);
  assert.equal(jobScheduleDue(print, laneReleased, { lastRunKeys }), false);
  assert.equal(jobScheduleDue(print, new Date("2026-12-09T16:50:00Z"), {}), false);
  assert.equal(jobScheduleDue(print, new Date("2026-12-11T16:36:12Z"), {}), false);
});

test("Monday source preflight and Friday book creation are untouched", () => {
  const preflight = baseJobs.find(item => item.id === "kdp-print-preflight");
  assert.deepEqual(preflight.schedule.days, ["monday"]);
  assert.equal(preflight.schedule.time, "15:30");
});

test("print publication stays within the daytime production window and uses the serialised KDP lane", () => {
  const print = baseJobs.find(item => item.id === "kdp-print-production");
  const minutes = clock => { const [hours, mins] = clock.split(":").map(Number); return hours * 60 + mins; };
  assert.ok(minutes(print.schedule.time) + print.schedule.catchUpMinutes < minutes("23:45"));
  assert.equal(print.executionLane, "aims-heavy");
  assert.ok(minutes(print.schedule.time) >= minutes("07:00"));
  assert.ok(minutes(print.schedule.time) + print.schedule.catchUpMinutes <= minutes("19:00"));
  for (const job of baseJobs.filter(item => item.group === "kdp" && item.id !== print.id)) {
    if (job.schedule.type !== "weekly") continue;
    if (!job.schedule.days.some(day => print.schedule.days.includes(day))) continue;
    assert.equal(job.executionLane, "aims-heavy", job.id + " must share the KDP serialisation lane");
  }
});

test("late KDP maintenance stays eligible while print production occupies the shared lane", () => {
  const late = [
    ["kdp-uk-royalty-floor-1635", 145],
    ["kdp-uk-royalty-floor-1735", 85],
    ["kdp-update-verification-1705", 115],
    ["kdp-print-pricing-1710", 110],
  ];
  for (const [id, catchUpMinutes] of late) {
    const job = baseJobs.find(item => item.id === id);
    assert.ok(job, id);
    assert.equal(job.executionLane, "aims-heavy", id);
    assert.equal(job.schedule.catchUpMinutes, catchUpMinutes, id);
    const [hour, minute] = job.schedule.time.split(":").map(Number);
    assert.equal(hour * 60 + minute + catchUpMinutes, 19 * 60, id);
  }
  const print = baseJobs.find(item => item.id === "kdp-print-production");
  assert.ok(print.schedule.catchUpMinutes <= 40, "Print admission must close before the 17:05 verification slot");
  assert.equal(print.consumeFailureWindow, true, "a failed KDP mutation must be settled for the day");
});
