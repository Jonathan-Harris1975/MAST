import test from "node:test";
import assert from "node:assert/strict";
import { baseJobs } from "../src/jobs.js";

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
});
