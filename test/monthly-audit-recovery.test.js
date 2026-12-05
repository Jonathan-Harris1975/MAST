import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseJobs, jobs } from "../src/jobs.js";
import { buildPayload, buildRunKey, isTimedJobDue, jobScheduleDue, monthlyAuditOutcome, nextRunForJob } from "../src/scheduler.js";
import { validateJobRegistry } from "../src/schedule-validation.js";

const website = baseJobs.find(({ id }) => id === "website-audit-recovery-pipeline");
const content = baseJobs.find(({ id }) => id === "aims-audit-recovery-pipeline");
const wake = baseJobs.find(({ id }) => id === `rams-power-resume-${website.id}`);
const at = (day, time = "21:30") => new Date(`2026-12-${day}T${time}:00Z`);

test("current-month website and content recovery use four spaced London slots", () => {
  for (const [job, expectedDays] of [[website, ["05", "07", "12", "17"]], [content, ["12", "14", "19", "24"]]]) {
    const days = Array.from({ length: 31 }, (_, index) => String(index + 1).padStart(2, "0"));
    assert.deepEqual(days.filter((day) => isTimedJobDue(job, at(day))), expectedDays);
    for (const day of expectedDays) {
      assert.equal(isTimedJobDue(job, at(day, "21:29")), false);
      assert.equal(isTimedJobDue(job, at(day, "23:29")), true);
      assert.equal(isTimedJobDue(job, at(day, "23:30")), false);
      assert.equal(buildRunKey(job, at(day, "23:29")), `${job.id}:Europe/London:2026-12-${day}:21:30`);
      assert.deepEqual(buildPayload(job, at(day)), { requestedBy: "MAST", auditMonth: "2026-12" });
    }
    assert.equal(nextRunForJob(job, at("04")), at(expectedDays[0]).toISOString());
  }
  assert.equal(isTimedJobDue(website, new Date("2026-07-04T20:30:00Z")), true);
  assert.equal(isTimedJobDue(website, new Date("2026-07-04T21:30:00Z")), true); // same catch-up key
  assert.equal(buildRunKey(website, new Date("2026-07-04T21:30:00Z")), "website-audit-recovery-pipeline:Europe/London:2026-07-04:21:30");
  const fifthFridayOnly = { ...website, schedule: { ...website.schedule, occurrence: 5, offsetDays: [3] } };
  assert.equal(isTimedJobDue(fifthFridayOnly, new Date("2026-06-01T20:30:00Z")), false); // May 29 + 3 days crosses boundary
  assert.deepEqual(validateJobRegistry(jobs), []);
});

test("a verified current-month completion skips audit, wake and preflight; previous months and failed receipts do not", () => {
  const preflight = jobs.find(({ id }) => id === `pretrigger-${website.id}-preflight`);
  const current = { completedMonthlyAudits: { website: { month: "2026-12", sessionId: "safe" } } };
  assert.equal(jobScheduleDue(website, at("05"), current), false);
  assert.equal(jobScheduleDue(wake, at("05", "21:00"), current), false);
  assert.equal(jobScheduleDue(preflight, at("05", "21:15"), current), false);
  assert.equal(jobScheduleDue(content, at("12"), current), true);
  assert.equal(jobScheduleDue(website, at("05"), { completedMonthlyAudits: { website: { month: "2026-11" } } }), true);
  assert.equal(jobScheduleDue(website, at("05"), { recentResults: [{ job: "website-audit-pipeline", ok: false }] }), true);
  assert.equal(jobScheduleDue(wake, at("05", "21:00"), {}), true);
  assert.equal(jobScheduleDue(preflight, at("05", "21:15"), {}), true);
});

const websiteReceipt = {
  status: "completed", phase: "completed",
  finalReportPdfUrl: "private-r2-ref/pdf",
  finalReportHtmlUrl: "private-r2-ref/html",
  finalReportJsonUrl: "private-r2-ref/json",
  synthesisState: "Complete", sourceStageHealth: { ok: true },
  ramsDispatch: { status: "completed", runId: "ram:test", completion: { status: "completed", runId: "ram:test", pipeline: "website" } },
};
const contentReceipt = {
  status: "completed",
  result: {
    reportUrl: "private-r2-ref/pdf", reportHtmlUrl: "private-r2-ref/html", reportJsonUrl: "private-r2-ref/json",
    synthesisState: "Complete", sourceRefresh: { freshnessLocked: true },
    ramsDispatch: { status: "completed", runId: "ram:test", completion: { status: "completed", runId: "ram:test", pipeline: "content" } },
  },
};

test("dashboard completion requires evidence, all report formats, and a real terminal RAMS run", () => {
  const verified = {
    reportSetComplete: true, synthesisComplete: true, sourceEvidenceComplete: true,
    ramsComplete: true, ramsRunId: "ram:test",
  };
  assert.deepEqual(monthlyAuditOutcome("website", websiteReceipt), verified);
  assert.deepEqual(monthlyAuditOutcome("content", contentReceipt), verified);
  assert.equal(monthlyAuditOutcome("website", { ...websiteReceipt, synthesisState: "Partial" }).synthesisComplete, false);
  assert.equal(monthlyAuditOutcome("website", { ...websiteReceipt, ramsDispatch: { status: "accepted", runId: "ram:test" } }).ramsComplete, false);
  assert.equal(monthlyAuditOutcome("website", { ...websiteReceipt, ramsDispatch: { ...websiteReceipt.ramsDispatch,
    completion: { ...websiteReceipt.ramsDispatch.completion, runId: "other-run" } } }).ramsComplete, false);
  assert.equal(monthlyAuditOutcome("content", { ...contentReceipt, result: { ...contentReceipt.result, reportHtmlUrl: " " } }).reportSetComplete, false);
  assert.equal(monthlyAuditOutcome("content", { ...contentReceipt, result: { ...contentReceipt.result, sourceRefresh: {} } }).sourceEvidenceComplete, false);
});

test("persisted audit recovery admits once per slot, refuses partial success, and stops after verified completion", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mast-monthly-recovery-"));
  const stateFile = path.join(tmp, "state.json");
  const posts = [];
  let receipt = { ...websiteReceipt, ramsDispatch: { status: "accepted", runId: "ram:test" } };
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === website.targetPath) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const stateBeforePost = JSON.parse(await readFile(stateFile, "utf8"));
      posts.push({ key: req.headers["x-idempotency-key"], body: JSON.parse(body), persisted: stateBeforePost.lastRunKeys[website.id] });
      res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ sessionId: "month-website-session" }));
      return;
    }
    if (req.method === "GET" && req.url === "/audits/website/jobs/month-website-session") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ job: receipt }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = stateFile;
    process.env.AIMS_API_KEY = "mock-only";
    process.env.MAST_AIMS_OPERATION_POLL_INTERVAL_MS = "5";
    process.env.MAST_AIMS_OPERATION_TIMEOUT_MS = "5000";
    const { runJob } = await import("../src/scheduler.js?monthly-audit-recovery");
    const url = `http://127.0.0.1:${server.address().port}${website.targetPath}`;
    const job = { ...website, url, targetUrl: url };
    const first = await runJob(job, { at: at("05") });
    assert.equal(first.ok, false);
    assert.match(first.asyncFailure.error, /ramsComplete/);
    assert.ok(!JSON.stringify(first.asyncJob).includes("private-r2-ref"));
    const restarted = await import("../src/scheduler.js?monthly-audit-recovery-restart");
    assert.equal((await restarted.runJob(job, { at: at("05", "21:50"), force: true })).reason, "already-ran-for-this-schedule-window");
    assert.equal((await restarted.runJob(job, { at: at("06"), force: true })).reason, "outside-audit-recovery-window");

    receipt = websiteReceipt;
    assert.equal((await restarted.runJob(job, { at: at("07") })).ok, true);
    const persisted = JSON.parse(await readFile(stateFile, "utf8"));
    assert.deepEqual(persisted.completedMonthlyAudits.website, {
      month: "2026-12", sessionId: "month-website-session", ramsRunId: "ram:test",
      completedAt: persisted.completedMonthlyAudits.website.completedAt,
    });
    assert.equal((await restarted.runJob(job, { at: at("12") })).reason, "monthly-audit-already-complete");
    assert.deepEqual(posts.map((p) => p.key), [buildRunKey(job, at("05")), buildRunKey(job, at("07"))]);
    assert.ok(posts.every((p) => p.persisted === p.key && p.body.auditMonth === "2026-12"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test("end-of-window notice is deadline-gated, retries one stable event after restart, and records delivery", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "mast-monthly-alert-"));
  const stateFile = path.join(temp, "state.json");
  try {
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = stateFile;
    const first = await import("../src/scheduler.js?monthly-alert-first");
    await first.loadState();
    const events = [];
    await first.reconcileMonthlyAuditNotices(at("18", "11:59"), async () => events.push("before-deadline"));
    await first.reconcileMonthlyAuditNotices(at("18", "12:00"), async (event) => {
      const state = JSON.parse(await readFile(stateFile, "utf8"));
      events.push([event.event_id, event.severity, state.monthlyAuditNotices.website.outcome]);
      throw new Error("Mock delivery failure");
    });
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).monthlyAuditNotices.website.outcome, "delivery_failed");
    const restarted = await import("../src/scheduler.js?monthly-alert-restart");
    await restarted.loadState();
    await restarted.reconcileMonthlyAuditNotices(at("18", "12:29"), async () => events.push("premature-retry"));
    await restarted.reconcileMonthlyAuditNotices(at("18", "12:30"), async (event) => {
      const state = JSON.parse(await readFile(stateFile, "utf8"));
      events.push([event.event_id, event.severity, state.monthlyAuditNotices.website.outcome]);
      return { ok: true, status: 202 };
    });
    await restarted.reconcileMonthlyAuditNotices(at("18", "18:00"), async () => events.push("repeat-after-delivery"));
    assert.deepEqual(events, Array(2).fill(["mast:monthly-audit-unverified:website:2026-12", "critical", "attempting"]));
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(state.monthlyAuditNotices.website.outcome, "delivered");
    assert.equal(state.monthlyAuditNotices.website.providerStatus, 202);
    assert.equal(state.monthlyAuditNotices.website.attempts, 2);
    assert.equal(first.monthlyAuditNoticeDue(website, at("19", "12:00"), { monthlyAuditNotices: {
      website: { month: "2026-12", attempts: 3, outcome: "delivery_failed" },
    } }), null);
    assert.equal(first.monthlyAuditNoticeDue(content, at("25", "12:00"), { completedMonthlyAudits: {
      content: { month: "2026-12" },
    } }), null);
    assert.equal(first.monthlyAuditNoticeDue(website, new Date("2027-01-01T23:00:00Z"), {}), null);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
