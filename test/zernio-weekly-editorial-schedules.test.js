import test from "node:test";
import assert from "node:assert/strict";
import { baseJobs } from "../src/jobs.js";
import { isTimedJobDue } from "../src/scheduler.js";
import { evaluateResponsePolicy } from "../src/response-policy.js";

test("MAST schedules independent Monday mini-series and Thursday podcast promotion", () => {
  for (const [id, day, time, path, lane] of [
    ["zernio-weekly-mini-series", "monday", "14:30", "/zernio/mini-series/weekly", "weekly-mini-series"],
    ["zernio-thursday-podcast-promo", "thursday", "14:30", "/zernio/podcast/thursday-promo", "podcast-thursday-promo"],
  ]) {
    const job = baseJobs.find(item => item.id === id);
    assert.ok(job);
    assert.deepEqual(job.schedule.days, [day]);
    assert.equal(job.schedule.time, time);
    assert.equal(job.schedule.timezone, "Europe/London");
    assert.equal(job.executionLane, "aims-heavy");
    assert.equal(job.group, "zernio-editorial");
    assert.equal(job.authEnv, "AIMS_API_KEY");
    assert.equal(job.targetPath, path);
    assert.equal(job.asyncStatus.statusPath, `/zernio/jobs/${lane}/{id}`);
    assert.equal(job.asyncStatus.statusField, "status");
    const terminalCheck = job.asyncStatus.terminalResponsePolicy.checks[0];
    if (lane === "weekly-mini-series") {
      assert.equal(terminalCheck.type, "optionalEditorialNoWork");
      assert.equal(terminalCheck.path, "result");
      assert.equal(terminalCheck.outcome, "no-suitable-topic");
    } else {
      assert.equal(terminalCheck.path, "result.ok");
      assert.equal(terminalCheck.value, true);
    }
    assert.equal(job.requestRetries, 0);
    assert.equal(job.consumeFailureWindow, true);
    assert.equal(job.schedule.catchUpMinutes, day === "thursday" ? 120 : 150);
  }
  const mini = baseJobs.find(x => x.id === "zernio-weekly-mini-series");
  const promo = baseJobs.find(x => x.id === "zernio-thursday-podcast-promo");
  assert.equal(isTimedJobDue(mini, new Date("2026-11-16T14:30:00Z")), true);
  assert.equal(isTimedJobDue(mini, new Date("2026-11-17T14:30:00Z")), false);
  assert.equal(isTimedJobDue(promo, new Date("2026-11-19T14:30:00Z")), true);
  assert.equal(isTimedJobDue(promo, new Date("2026-11-18T14:30:00Z")), false);

  const backstop = baseJobs.find(x => x.id === "zernio-thursday-podcast-promo-backstop");
  assert.ok(backstop);
  assert.deepEqual(backstop.schedule, {
    type: "weekly", days: ["thursday"], time: "16:45", timezone: "Europe/London", catchUpMinutes: 35,
  });
  assert.deepEqual(backstop.pretriggerOffsets, { health: 45, preflight: 25, warmup: 10 });
  assert.equal(backstop.executionLane, "aims-heavy");
  assert.equal(backstop.group, "zernio-editorial");
  assert.equal(backstop.targetPath, promo.targetPath);
  assert.equal(backstop.asyncStatus.statusPath, promo.asyncStatus.statusPath);
  assert.equal(backstop.requestRetries, 0);
  assert.equal(backstop.consumeFailureWindow, true);
  assert.equal(backstop.asyncStatus.pollUntilLocalTime, "18:15");
  assert.equal(isTimedJobDue(backstop, new Date("2026-11-19T17:19:59Z")), true);
  assert.equal(isTimedJobDue(backstop, new Date("2026-11-19T17:20:00Z")), false);
  assert.equal(isTimedJobDue(backstop, new Date("2026-11-19T16:45:00Z")), true);
  assert.equal(isTimedJobDue(backstop, new Date("2026-11-19T16:44:00Z")), false);
  assert.equal(isTimedJobDue(backstop, new Date("2026-11-18T16:45:00Z")), false);
});

test("Mast does not double-schedule Friday or unrelated daily Zernio content", () => {
  const scheduled = baseJobs.filter(job => job.group === "zernio-editorial");
  assert.deepEqual(scheduled.map(job => job.id).sort(), [
    "zernio-thursday-podcast-promo",
    "zernio-thursday-podcast-promo-backstop",
    "zernio-weekly-mini-series",
  ]);
  const daily = baseJobs.filter(job => /^zernio-(monday|thursday)$/.test(job.id));
  assert.equal(daily.every(job => job.schedule.type === "manual"), true);
  for (const day of ["monday", "thursday"]) {
    const at = "14:30";
    assert.equal(baseJobs.filter(job => job.executionLane === "aims-heavy" &&
      job.schedule?.type === "weekly" && job.schedule?.time === at &&
      job.schedule.days?.includes(day)).length, 1);
  }
  assert.equal(baseJobs.filter(job => job.executionLane === "aims-heavy" &&
    job.schedule?.type === "weekly" && job.schedule?.time === "16:45" &&
    job.schedule.days?.includes("thursday")).length, 1);
});


test("Thursday and newsletter late receipts do not count as successful recovery", () => {
  for (const id of ["zernio-thursday-podcast-promo-backstop", "zernio-newsletter-promo-friday"]) {
    const job = baseJobs.find(candidate => candidate.id === id);
    const policy = job.asyncStatus.terminalResponsePolicy;
    const outcome = (matchesOriginalTime) => evaluateResponsePolicy(policy, JSON.stringify({
      result: { ok: true, confirmed: true, scheduleVerification: { accepted: true, matchesOriginalTime } },
    }));
    assert.equal(outcome(true).ok, true);
    assert.equal(outcome(false).ok, false);
    assert.equal(outcome(undefined).ok, false);
  }
});
