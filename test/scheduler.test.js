import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseJobs, collisionSafeAuditClock, HIVE_GOVERNED_REPOSITORIES, jobs, pretriggerJobs } from "../src/jobs.js";
import { evaluateResponsePolicy } from "../src/response-policy.js";
import { aimsBaseUrl } from "../src/service-origins.js";
import { asyncObservationBudget, oneOffAuditAdmissionReason, buildRequestHeaders, buildRunKey, dueJobPriority, isTimedJobDue, jobScheduleDue, nextRunForJob, requiredServiceStates, requiredServicesReady, serviceHealthUrl, failedWindowRetryEligible, responseReportsFailure, retryNotBefore, fetchWithRetry, resultSummary } from "../src/scheduler.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("weekly KDP research stops holding the shared lane at 15:20 London", () => {
  const job = baseJobs.find(item => item.id === "kdp-weekly-research");
  assert.equal(job.executionLane, "aims-heavy");
  const budget = value => asyncObservationBudget(job, new Date(value), 6 * 60 * 60_000);
  assert.deepEqual(budget("2026-12-10T14:07:37Z"), { bounded: true, timeoutMs: 4_343_000 });
  assert.deepEqual(budget("2026-07-09T14:19:59Z"), { bounded: true, timeoutMs: 1_000 });
  assert.deepEqual(budget("2026-07-09T14:20:00Z"), { bounded: true, timeoutMs: 0 });
  assert.deepEqual(budget("2026-12-10T16:10:00Z"), { bounded: true, timeoutMs: 0 });
  const print = baseJobs.find(item => item.id === "kdp-print-production");
  assert.equal(asyncObservationBudget(print).bounded, false);
});

const operationIds = [
  "operation-monday-am", "operation-tuesday-am", "operation-wednesday-am",
  "operation-thursday-am", "operation-friday-am", "operation-friday-pm",
];

const legacyContentIds = [
  "rss-rewrite", "outreach-batch-next", "podcast-run", "blog-weekly-build", "blog-daily-social-build",
  "newsletter-ai-edge-generate", "newsletter-ai-edge-send", "zernio-monday", "zernio-tuesday",
  "zernio-wednesday", "zernio-thursday", "zernio-friday", "zernio-saturday", "zernio-sunday",
  "zernio-weekly-quiz", "zernio-ebooks-weekly", "blotato-news-insight-publish",
  "blotato-model-verdict-publish", "blotato-ai-at-work-publish", "blotato-reality-check-publish",
  "blotato-ai-playbook-publish",
];

test("scheduler never treats explicit JSON failure as completed content", () => {
  for (const value of [
    { ok: false }, { ok: true, failed: true }, { partialFailure: true },
    { quarantined: true }, { ok: true, result: { ok: false } },
    { ok: true, status: "completed-with-failures" },
    { job: { status: "failed" } },
  ]) assert.equal(responseReportsFailure(JSON.stringify(value)), true);
  for (const value of [
    { ok: true, status: "already_dispatched" },
    { ok: true, status: "completed" },
    { ok: true, skipped: true, reason: "already-delivered" },
    { count: 5 },
  ]) assert.equal(responseReportsFailure(JSON.stringify(value)), false);
  assert.equal(responseReportsFailure("not json"), false);
});

test("ordinary failed jobs back off across the catch-up window and cannot replay success", () => {
  const job = { id: "outreach-recovery-window-test", group: "outreach" };
  const key = "outreach-recovery-window-test:Europe/London:2026-11-13:09:00";
  const at = new Date("2026-11-13T16:05:00Z");
  assert.equal(failedWindowRetryEligible(job, key, at, { recentResults: [] }), true);
  const once = { job: job.id, runKey: key, ok: false,
    finishedAt: "2026-11-13T16:03:00Z" };
  assert.equal(failedWindowRetryEligible(job, key, at, { recentResults: [once] }), false);
  assert.equal(failedWindowRetryEligible(job, key, new Date("2026-11-13T16:08:00Z"),
    { recentResults: [once] }), true);
  const twice = { ...once, finishedAt: "2026-11-13T16:09:00Z" };
  assert.equal(failedWindowRetryEligible(job, key, new Date("2026-11-13T16:20:00Z"),
    { recentResults: [twice, once] }), false);
  assert.equal(failedWindowRetryEligible(job, key, new Date("2026-11-13T16:24:00Z"),
    { recentResults: [twice, once] }), true);
  const confirmed = { ...once, ok: true };
  assert.equal(failedWindowRetryEligible(job, key, new Date("2026-11-13T17:00:00Z"),
    { recentResults: [twice, confirmed] }), false);
  assert.equal(failedWindowRetryEligible(job, key, at,
    { recentResults: [{ ...once, finishedAt: null }] }), false);
});

test("failed operation windows are paced and backstops reuse the canonical idempotency key", () => {
  const operation = baseJobs.find((job) => job.id === "operation-friday-am");
  const backstop = baseJobs.find((job) => job.id === "operation-friday-am-afternoon-backstop");
  assert.ok(operation && backstop);

  const startedAt = new Date("2026-11-13T10:00:00.000Z");
  const runKey = buildRunKey(operation, startedAt);
  const failed = {
    job: operation.id,
    runKey,
    ok: false,
    operationStatus: "failed",
    providerReportedFailure: true,
    finishedAt: startedAt.toISOString(),
  };
  const currentState = { recentResults: [failed], lastRunKeys: {} };
  assert.equal(jobScheduleDue(operation, new Date("2026-11-13T10:04:00.000Z"), currentState), false);
  assert.equal(jobScheduleDue(operation, new Date("2026-11-13T10:05:00.000Z"), currentState), true);

  const backstopAt = new Date("2026-11-13T06:30:00.000Z");
  const canonicalKey = buildRunKey(operation, backstopAt);
  const recoveryKey = buildRunKey(backstop, backstopAt);
  assert.notEqual(recoveryKey, canonicalKey, "scheduler identities remain distinct");
  const canonicalHeaders = buildRequestHeaders({ ...operation, authEnv: undefined }, canonicalKey);
  const recoveryHeaders = buildRequestHeaders({ ...backstop, authEnv: undefined }, recoveryKey);
  assert.equal(recoveryHeaders["x-idempotency-key"], canonicalHeaders["x-idempotency-key"]);
  assert.equal(recoveryHeaders["x-operation-recovery-of"], canonicalKey);
});

test("MAST exposes five AM windows plus the Friday podcast window", () => {
  const operations = baseJobs.filter((job) => job.group === "operations");
  assert.deepEqual(operations.map((job) => job.id).sort(), [...operationIds].sort());
  assert.equal(operations.length, 6);
  for (const job of operations) {
    assert.equal(job.method, "POST");
    assert.equal(job.authEnv, "AIMS_API_KEY");
    assert.equal(new URL(job.url).origin, aimsBaseUrl());
    assert.match(new URL(job.url).pathname, /^\/ops\/run\//);
    assert.equal("urlEnv" in job, false);
  }
});

test("AIMS remains always-on and AM operations begin at 04:00 with catch-up protection", () => {
  assert.equal(baseJobs.some((job) => job.id.startsWith("aims-power-")), false);
  for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"]) {
    const am = baseJobs.find((job) => job.id === `operation-${day}-am`);
    assert.equal(am.schedule.time, process.env.MAST_AM_OPERATION_TIME || "04:00");
    assert.equal(am.schedule.catchUpMinutes, Number(process.env.MAST_AM_OPERATION_CATCH_UP_MINUTES || 180));
    assert.deepEqual(am.requiredServices, ["aims"]);
  }
});

test("all weekday content and podcast windows have two bounded, safe same-day backstops", () => {
  const backstops = baseJobs.filter((job) => job.group === "operations-backstop");
  assert.equal(backstops.length, 12);
  assert.ok(pretriggerJobs.every((job) => job.sourceJobId
    ? !backstops.some((backstop) => backstop.id === job.sourceJobId) : true),
    "content recovery backstops must not multiply pretrigger jobs");
  for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"]) {
    for (const [slot, time] of [["afternoon", "06:30"], ["evening", "08:25"]]) {
      const job = backstops.find((item) => item.id === `operation-${day}-am-${slot}-backstop`);
      assert.ok(job);
      assert.equal(job.schedule.time, time);
      assert.deepEqual(job.schedule.days, [day]);
      assert.equal(job.targetPath, `/ops/run/${day}-am`);
    }
  }
  for (const [slot, time] of [["evening", "10:30"], ["late", "13:00"]]) {
    const job = backstops.find((item) => item.id === `operation-friday-pm-${slot}-backstop`);
    assert.ok(job);
    assert.equal(job.schedule.time, time);
    assert.equal(job.targetPath, "/ops/run/friday-pm");
  }
  for (const job of backstops) {
    assert.equal(job.schedule.type, "weekly");
    assert.equal(job.schedule.timezone, "Europe/London");
    const expectedCatchUp = job.id === "operation-friday-pm-late-backstop" ? 35
      : job.id.endsWith("-am-afternoon-backstop") ? 75 : 45;
    assert.equal(job.schedule.catchUpMinutes, expectedCatchUp);
    const [hour, minute] = job.schedule.time.split(":").map(Number);
    const deadline = job.id.includes("-am-") ? 10 * 60 + 30 : 14 * 60;
    assert.ok(hour * 60 + minute + job.schedule.catchUpMinutes <= deadline - 25,
      `${job.id} must leave at least 25 minutes before the earliest posting target`);
    assert.deepEqual(job.requiredServices, ["aims"]);
    assert.equal(job.requestRetries, 0, "never speculate on an ambiguous POST");
    assert.equal(job.consumeFailureWindow, true, "each bounded backstop runs at most once");
    assert.equal(job.authEnv, "AIMS_API_KEY");
  }
  const first = backstops.find((job) => job.id === "operation-monday-am-afternoon-backstop");
  assert.equal(isTimedJobDue(first, new Date("2026-07-06T05:29:59Z")), false);
  assert.equal(isTimedJobDue(first, new Date("2026-07-06T05:30:00Z")), true);
  assert.equal(isTimedJobDue(first, new Date("2026-07-06T06:46:00Z")), false);
  assert.equal(isTimedJobDue(first, new Date("2026-07-05T05:30:00Z")), false);
  for (const job of baseJobs.filter((item) => item.group === "operations")) {
    assert.equal(job.requestRetries, 0, "original content requests cannot speculatively replay");
  }
});

test("weekend AI Edge editions are retried only inside their delivery cutoffs", () => {
  const backstops = baseJobs.filter((job) => job.group === "newsletter-backstop");
  assert.equal(backstops.length, 4);
  for (const [day, times] of [
    ["saturday", ["17:25", "17:40"]],
    ["sunday", ["05:25", "05:40"]],
  ]) {
    for (const [index, time] of times.entries()) {
      const job = backstops.find((item) => item.id === `newsletter-ai-edge-${day}-send-backstop-${index + 1}`);
      assert.ok(job);
      assert.deepEqual(job.schedule.days, [day]);
      assert.equal(job.schedule.time, time);
      assert.equal(job.schedule.catchUpMinutes, 5);
      assert.equal(job.targetPath, `/newsletter/weekend/send/${day}`);
      assert.equal(job.requestRetries, 0);
      assert.equal(job.consumeFailureWindow, true);
      assert.equal(job.responsePolicy.checks[0].path, "ok");
      assert.equal(job.responsePolicy.checks[0].value, true);
    }
  }
  assert.ok(pretriggerJobs.every((job) =>
    !backstops.some((backstop) => job.sourceJobId === backstop.id)));
});

test("legacy task-level content jobs remain manual fallbacks and cannot double-fire", () => {
  for (const id of legacyContentIds) {
    const job = baseJobs.find((item) => item.id === id);
    assert.ok(job, `${id} should remain available for manual recovery`);
    assert.equal(job.schedule.type, "manual", `${id} must not retain an independent schedule`);
    assert.equal("urlEnv" in job, false, `${id} must derive from the canonical AIMS origin`);
  }
});

test("Blotato first and late backstops are weekday-only, idempotent and verify terminal jobs", () => {
  const backstops = baseJobs.filter((job) => job.group === "blotato-recovery");
  assert.equal(backstops.length, 13);
  for (const [id, time, days] of [
    ["blotato-weekday-am-backstop", "07:50", ["monday", "tuesday", "wednesday", "thursday"]],
    ["blotato-friday-am-backstop", "07:50", ["friday"]],
    ["blotato-weekday-am-late-backstop", "08:35", ["monday", "tuesday", "wednesday", "thursday", "friday"]],
  ]) {
    const am = backstops.find((job) => job.id === id);
    assert.ok(am);
    assert.deepEqual(am.schedule.days, days);
    assert.equal(am.schedule.time, time);
    assert.equal(am.targetPath, "/blotato/autoshorts/schedule");
    const friday = new Date(`2026-11-13T${time}:00Z`);
    assert.equal(isTimedJobDue(am, friday), days.includes("friday"));
    assert.equal(isTimedJobDue(am, new Date(`2026-11-12T${time}:00Z`)), days.includes("thursday"));
    assert.equal(isTimedJobDue(am, new Date(`2026-11-14T${time}:00Z`)), false);
  }
  for (const [day, lane] of [
    ["monday", "news-insight"], ["tuesday", "model-verdict"],
    ["wednesday", "ai-at-work"], ["thursday", "reality-check"],
    ["friday", "ai-playbook"],
  ]) {
    for (const [suffix, time] of [["backstop", "11:50"], ["late-backstop", "14:10"]]) {
      const pm = backstops.find((job) => job.id === `blotato-${day}-pm-${suffix}`);
      assert.ok(pm);
      assert.deepEqual(pm.schedule.days, [day]);
      assert.equal(pm.schedule.time, time);
      assert.equal(pm.targetPath, `/blotato/shorts/${lane}/schedule`);
    }
  }
  for (const job of backstops) {
    assert.equal(job.schedule.type, "weekly");
    assert.equal(job.schedule.timezone, "Europe/London");
    const [hour, minute] = job.schedule.time.split(":").map(Number);
    const am = job.targetPath === "/blotato/autoshorts/schedule";
    const startToAir = (am ? 10 * 60 + 30 : 16 * 60 + 30) - hour * 60 - minute;
    assert.ok(startToAir - job.schedule.catchUpMinutes >= 90);
    assert.equal(job.asyncStatus.pollUntilLocalTime, am ? (job.schedule.time === "07:50" ? "08:33" : "10:15")
      : job.schedule.days[0] === "friday" ? "16:15"
        : ["wednesday", "thursday"].includes(job.schedule.days[0]) ? "18:45" : "18:15");
    assert.equal(job.schedule.catchUpMinutes, am ? (job.id.includes("late") ? 25 : 30) : 50);
    assert.equal(job.authEnv, "AIMS_API_KEY");
    assert.equal(job.requestRetries, 0);
    assert.equal(job.consumeFailureWindow, true);
    assert.deepEqual(job.requiredServices, ["aims"]);
    assert.equal(job.asyncStatus.statusField, "job.status");
    assert.equal(job.asyncStatus.statusPath, "/blotato/jobs/{id}");
    assert.equal(job.asyncStatus.pollTimeoutMs, 75 * 60_000);
    assert.deepEqual(job.asyncStatus.terminalResponsePolicy.checks.map((check) => check.type), [
      "equals", "arrayKeySetEquals", "arrayEveryEquals", "arrayEveryHasIdentifier",
    ]);
  }
});

test("Blotato backstops fail closed without every platform's confirmed, identifiable receipt", () => {
  const miniSeries = baseJobs.find((job) => job.id === "zernio-weekly-mini-series");
  assert.equal(miniSeries.asyncStatus.terminalResponsePolicy.checks[0].type, "optionalEditorialNoWork");
  assert.equal(miniSeries.asyncStatus.terminalResponsePolicy.checks[0].outcome, "no-suitable-topic");
  assert.deepEqual(miniSeries.asyncStatus.terminalResponsePolicy.checks[0].reasons,
    ["research-panel-skip", "research-threshold-not-met", "mini-series-no-suitable-topic"]);

  const policy = baseJobs.find((job) => job.id === "blotato-wednesday-pm-backstop").asyncStatus.terminalResponsePolicy;
  const complete = [
    { platform: "youtube", confirmed: true, postSubmissionId: "yt-post" },
    { platform: "facebook", confirmed: true, scheduleId: "fb-schedule" },
    { platform: "instagram", confirmed: true, postSubmissionId: "ig-post" },
    { platform: "tiktok", confirmed: true, scheduleId: "tt-schedule" },
  ];
  const verify = (posts, { ok = true, duplicatePrevented = false } = {}) =>
    evaluateResponsePolicy(policy, JSON.stringify({ duplicatePrevented, job: { status: "completed", result: { ok, posts } } }));
  assert.equal(verify(complete).ok, true);
  assert.equal(verify(complete, { duplicatePrevented: true }).ok, true);
  assert.equal(verify(complete.slice(1)).failures[0].type, "arrayKeySetEquals");
  assert.equal(verify([...complete.slice(1), complete[1]]).failures[0].type, "arrayKeySetEquals");
  assert.equal(verify([{ ...complete[0], confirmed: false }, ...complete.slice(1)]).failures[0].type, "arrayEveryEquals");
  assert.equal(verify([{ ...complete[0], postSubmissionId: " " }, ...complete.slice(1)]).failures[0].type, "arrayEveryHasIdentifier");
  assert.equal(verify([{ ...complete[0], postSubmissionId: complete[2].postSubmissionId }, ...complete.slice(1)]).failures[0].type, "arrayEveryHasIdentifier");
  assert.equal(verify(complete, { ok: false }).ok, false);
  assert.equal(verify(undefined, { duplicatePrevented: true }).ok, false);
});

test("Blotato Wednesday production observer stops at the London cutoff", () => {
  const job = baseJobs.find((item) => item.id === "blotato-wednesday-pm-backstop");
  assert.deepEqual(asyncObservationBudget(job, new Date("2026-12-09T18:44:59Z")), { bounded: true, timeoutMs: 1000 });
  assert.deepEqual(asyncObservationBudget(job, new Date("2026-12-09T18:46:00Z")), { bounded: true, timeoutMs: 0 });
});

test("Blotato scheduler rejects a terminal partial result and verifies the later exact-slot duplicate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mast-blotato-receipts-"));
  const sessionId = "BLT-ai-at-work-2026-12-09-pm";
  const stateEnv = { AIMS_API_KEY: "test-token", MAST_STATE_BACKEND: "local", STATE_FILE: path.join(tempDir, "state.json") };
  const previous = Object.fromEntries(Object.keys(stateEnv).map((key) => [key, process.env[key]]));
  const complete = ["facebook", "instagram", "tiktok", "youtube"].map((platform) =>
    ({ platform, confirmed: true, postSubmissionId: `${platform}-retained` }));
  let providerPosts = complete.slice(0, 3);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const post = req.method === "POST";
    res.writeHead(post ? 202 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(post
      ? { ok: true, sessionId, started: false, duplicatePrevented: true }
      : { ok: true, job: { status: "completed", result: { ok: true, posts: providerPosts } } }));
  });
  await listen(server);
  try {
    Object.assign(process.env, stateEnv);
    const { runJob } = await import(`../src/scheduler.js?blotato-receipts=${Date.now()}`);
    const withTestOrigin = (id) => {
      const definition = baseJobs.find((job) => job.id === id);
      const url = `http://127.0.0.1:${server.address().port}${definition.targetPath}`;
      // These loopback fixtures exercise receipts and timers, not the wall-clock
      // London cutoff. The separate budget test below pins that cutoff explicitly.
      const { pollUntilLocalTime: _cutoff, ...asyncStatus } = definition.asyncStatus;
      return { ...definition, asyncStatus, url, targetUrl: url };
    };
    const first = withTestOrigin("blotato-wednesday-pm-backstop");
    const later = withTestOrigin("blotato-wednesday-pm-late-backstop");
    const context = { at: new Date("2026-12-09T11:50:00Z"), trigger: "test" };
    const partial = await runJob(first, context);
    assert.equal(partial.status, 202);
    assert.equal(partial.ok, false);
    assert.equal(partial.asyncFailure.responsePolicy.failures[0].type, "arrayKeySetEquals");
    assert.equal((await runJob(first, context)).skipped, true);
    providerPosts = complete;
    const verified = await runJob(later, { ...context, at: new Date("2026-12-09T14:10:00Z") });
    assert.equal(verified.ok, true);
    assert.deepEqual(requests, [
      "POST /blotato/shorts/ai-at-work/schedule", `GET /blotato/jobs/${sessionId}`,
      "POST /blotato/shorts/ai-at-work/schedule", `GET /blotato/jobs/${sessionId}`,
    ]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await close(server);
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Blotato observation timeout aborts a stalled status body and releases the shared lane", { timeout: 5000 }, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mast-blotato-observe-"));
  const sessionId = "BLT-ai-at-work-2026-12-09-pm";
  const stateEnv = {
    AIMS_API_KEY: "test-token",
    MAST_STATE_BACKEND: "local",
    STATE_FILE: path.join(tempDir, "state.json"),
    MAST_AIMS_OPERATION_TIMEOUT_MS: "300",
    MAST_AIMS_OPERATION_POLL_INTERVAL_MS: "10",
  };
  const previous = Object.fromEntries(Object.keys(stateEnv).map((key) => [key, process.env[key]]));
  const complete = ["facebook", "instagram", "tiktok", "youtube"].map((platform) =>
    ({ platform, confirmed: true, postSubmissionId: `${platform}-retained` }));
  let completed = false;
  const requests = [];
  let startedStatusBody;
  const stalledStatusBody = new Promise((resolve) => { startedStatusBody = resolve; });
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "POST") {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessionId, started: false, duplicatePrevented: true }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (completed) {
      res.end(JSON.stringify({ ok: true, job: { status: "completed", phase: "publish-confirmed", result: { ok: true, posts: complete } } }));
    } else if (requests.filter((entry) => entry.startsWith("GET ")).length === 1) {
      res.end(JSON.stringify({ ok: true, job: { status: "running", phase: "video-rendering" } }));
    } else {
      res.write('{"job":');
      startedStatusBody();
    }
  });
  await listen(server);
  try {
    Object.assign(process.env, stateEnv);
    const { runJob } = await import(`../src/scheduler.js?blotato-observe=${Date.now()}`);
    const withTestOrigin = (id) => {
      const definition = baseJobs.find((job) => job.id === id);
      const url = `http://127.0.0.1:${server.address().port}${definition.targetPath}`;
      // These loopback fixtures exercise receipts and timers, not the wall-clock
      // London cutoff. The separate budget test below pins that cutoff explicitly.
      const { pollUntilLocalTime: _cutoff, ...asyncStatus } = definition.asyncStatus;
      return { ...definition, asyncStatus, url, targetUrl: url };
    };
    const first = withTestOrigin("blotato-wednesday-pm-backstop");
    const later = withTestOrigin("blotato-wednesday-pm-late-backstop");
    const firstWindow = { at: new Date("2026-12-09T11:50:00Z"), trigger: "test" };
    const lateWindow = { at: new Date("2026-12-09T14:10:00Z"), trigger: "test" };
    const watching = runJob(first, firstWindow);
    await Promise.race([
      stalledStatusBody,
      watching.then((result) => { throw new Error(`Observer settled before the fixture could stall: ${result.reason || "unknown"}`); }),
    ]);
    assert.equal((await runJob(later, lateWindow)).reason, "execution-lane-busy");
    const timeout = await watching;
    assert.equal(timeout.ok, false);
    assert.equal(timeout.reason, "async-observation-timeout");
    assert.match(timeout.errorMessage, /after 300ms; upstream outcome unverified/);
    assert.deepEqual(timeout.asyncFailure, { status: "running", phase: "video-rendering", asyncId: sessionId });
    assert.equal(resultSummary(timeout).asyncPhase, "video-rendering");
    assert.equal((await runJob(first, firstWindow)).skipped, true);
    completed = true;
    assert.equal((await runJob(later, lateWindow)).ok, true);
    assert.equal(requests.filter((entry) => entry.startsWith("POST ")).length, 2);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    server.closeAllConnections();
    await close(server);
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function guestArticleScheduleRegistry(value) {
  const previous = process.env.MAST_GUEST_ARTICLE_OUTREACH_ENABLED;
  try {
    if (value === undefined) delete process.env.MAST_GUEST_ARTICLE_OUTREACH_ENABLED;
    else process.env.MAST_GUEST_ARTICLE_OUTREACH_ENABLED = value;
    return await import(`../src/jobs.js?guest-article-schedule-${value}`);
  } finally {
    if (previous === undefined) delete process.env.MAST_GUEST_ARTICLE_OUTREACH_ENABLED;
    else process.env.MAST_GUEST_ARTICLE_OUTREACH_ENABLED = previous;
  }
}

test("Guest Article scheduling is inactive until deliberately enabled", async () => {
  for (const value of [undefined, "false"]) {
    const { baseJobs, pretriggerJobs } = await guestArticleScheduleRegistry(value);
    const job = baseJobs.find((item) => item.id === "outreach-weekday-am");
    assert.ok(job);
    assert.equal(job.schedule.type, "manual");
    assert.equal(baseJobs.filter((item) => item.group === "outreach" && item.schedule.type !== "manual").length, 0);
    assert.equal(pretriggerJobs.some((item) => item.sourceJobId === job.id), false);
  }
});

test("When deliberately enabled, Outreach is automated exactly three times weekly under MAST", async () => {
  const { baseJobs } = await guestArticleScheduleRegistry("true");
  assert.equal(baseJobs.filter((job) => job.group === "outreach" && job.schedule.type !== "manual").length, 1);
  for (const [id, time] of [["outreach-weekday-am", "09:00"]]) {
    const job = baseJobs.find((item) => item.id === id);
    assert.ok(job);
    assert.deepEqual(job.schedule.days, ["monday", "wednesday", "friday"]);
    assert.equal(job.schedule.time, time);
    assert.equal(job.schedule.timezone, "Europe/London");
    assert.equal(job.targetPath, "/outreach/batch/next");
    assert.deepEqual(job.requiredServices, ["aims"]);
  }
  assert.equal(baseJobs.some((job) => job.group === "outreach" && job.schedule.type !== "manual" && job.schedule.time !== "09:00"), false);
  assert.equal(baseJobs.some((job) => job.group === "outreach" && job.schedule.type !== "manual" && job.schedule.days.some((day) => ["tuesday", "thursday", "saturday", "sunday"].includes(day))), false);
});

test("Outreach schedule remains London-time and rejects reserved days and afternoon recovery", async () => {
  const { baseJobs } = await guestArticleScheduleRegistry("true");
  const job = baseJobs.find((item) => item.id === "outreach-weekday-am");
  assert.ok(job);
  assert.equal(isTimedJobDue(job, new Date("2026-01-05T09:00:00.000Z")), true, "winter Monday 09:00 GMT");
  assert.equal(isTimedJobDue(job, new Date("2026-07-06T08:00:00.000Z")), true, "summer Monday 09:00 BST");
  assert.equal(isTimedJobDue(job, new Date("2026-01-06T09:00:00.000Z")), false, "Tuesday is reserved");
  assert.equal(isTimedJobDue(job, new Date("2026-01-08T09:00:00.000Z")), false, "Thursday is reserved");
  assert.equal(isTimedJobDue(job, new Date("2026-01-05T11:00:00.000Z")), false, "the catch-up window does not create an afternoon run");
});

test("Cloudflare cache is purged Monday to Friday at 02:00 Europe/London", () => {
  const job = baseJobs.find((item) => item.id === "cloudflare-daily-purge");
  assert.ok(job);
  assert.deepEqual(job.schedule, {
    type: "weekly",
    days: ["monday", "tuesday", "wednesday", "thursday", "friday"],
    time: process.env.MAST_CLOUDFLARE_PURGE_TIME || "02:00",
    timezone: "Europe/London",
    catchUpMinutes: Number(process.env.MAST_CLOUDFLARE_PURGE_CATCH_UP_MINUTES || 120),
  });
  assert.equal(job.targetPath, "/cloudflare/purge");
  assert.equal(job.authEnv, "AIMS_API_KEY");
  assert.deepEqual(job.requiredServices, ["aims"]);
  assert.deepEqual(job.body, { purge_everything: true });
  assert.equal(job.consumeFailureWindow, true);

  // 02:00 Europe/London is 01:00 UTC during British Summer Time.
  assert.equal(isTimedJobDue(job, new Date("2026-09-24T01:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-09-25T01:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-09-24T00:59:00.000Z")), false);
});

test("one.com cleanup permanently covers Info, Admin and Newsletter every Monday at noon UK time", () => {
  const job = baseJobs.find((item) => item.id === "onecom-mailbox-cleanup");
  assert.ok(job);
  assert.deepEqual(job.schedule, {
    type: "weekly",
    days: ["monday"],
    time: "12:00",
    timezone: "Europe/London",
    catchUpMinutes: 180,
  });
  assert.equal(job.targetPath, "/comms-hub/email/maintenance/cleanup");
  assert.equal(job.authEnv, "AIMS_API_KEY");
  assert.deepEqual(job.requiredServices, ["aims"]);
  assert.deepEqual(job.body, { confirmation: "permanently-delete-trash-and-spam" });
  assert.equal(job.requestRetries, 0);
  assert.equal(job.consumeFailureWindow, false, "failed cleanup must remain eligible for recovery within the weekly window");
  const accountSet = job.responsePolicy.checks.find((check) => check.type === "arrayKeySetEquals");
  assert.deepEqual(accountSet.values, ["info", "admin", "newsletter"]);

  // British Summer Time: local noon is 11:00 UTC on consecutive Mondays.
  assert.equal(isTimedJobDue(job, new Date("2026-08-03T10:59:00.000Z")), false);
  assert.equal(isTimedJobDue(job, new Date("2026-08-03T11:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-08-10T11:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-08-03T13:59:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-08-03T14:00:00.000Z")), false);
  assert.equal(isTimedJobDue(job, new Date("2026-08-04T11:00:00.000Z")), false);
  // Winter noon is 12:00 UTC; the retired 06:00 slot must not run.
  assert.equal(isTimedJobDue(job, new Date("2026-12-07T06:00:00.000Z")), false);
  assert.equal(isTimedJobDue(job, new Date("2026-12-07T12:00:00.000Z")), true);
});

test("failed one.com mailbox cleanup is retried within the same schedule window", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mast-mailbox-cleanup-"));
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls += 1;
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "AIMS unavailable" }));
  });
  await listen(server);
  const { port } = server.address();

  const previousAimsKey = process.env.AIMS_API_KEY;
  const previousStateBackend = process.env.MAST_STATE_BACKEND;
  const previousStateFile = process.env.STATE_FILE;
  try {
    process.env.AIMS_API_KEY = "test-token";
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = path.join(tempDir, "state.json");
    const { runJob } = await import(`../src/scheduler.js?mailbox-cleanup=${Date.now()}`);

    const cleanup = {
      id: "onecom-mailbox-cleanup",
      group: "email-maintenance",
      description: "Permanently empty the one.com Trash and Junk/Spam folders.",
      method: "POST",
      schedule: {
        type: "weekly",
        days: ["monday"],
        time: "12:00",
        timezone: "Europe/London",
        catchUpMinutes: 180,
      },
      url: `http://127.0.0.1:${port}/comms-hub/email/maintenance/cleanup`,
      targetUrl: `http://127.0.0.1:${port}/comms-hub/email/maintenance/cleanup`,
      targetPath: "/comms-hub/email/maintenance/cleanup",
      body: { confirmation: "permanently-delete-trash-and-spam" },
      authEnv: "AIMS_API_KEY",
      requiredServices: ["aims"],
      requestRetries: 0,
      consumeFailureWindow: false,
    };

    const at = new Date("2026-11-02T12:00:00.000Z");

    const first = await runJob(cleanup, { at, trigger: "test" });
    assert.equal(first.ok, false);
    assert.equal(first.status, 503);
    assert.equal(first.skipped, undefined);

    const second = await runJob(cleanup, { at, trigger: "test" });
    assert.equal(second.skipped, undefined, "failed cleanup must be retried within the same schedule window, not skipped as already-ran-for-this-schedule-window");
    assert.equal(calls, 2, "the failed cleanup POST must be retried within the same schedule window");
  } finally {
    if (previousAimsKey === undefined) delete process.env.AIMS_API_KEY; else process.env.AIMS_API_KEY = previousAimsKey;
    if (previousStateBackend === undefined) delete process.env.MAST_STATE_BACKEND; else process.env.MAST_STATE_BACKEND = previousStateBackend;
    if (previousStateFile === undefined) delete process.env.STATE_FILE; else process.env.STATE_FILE = previousStateFile;
    await close(server);
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scheduled mailbox cleanup retains redacted results and retries only confirmed temporary provider failures", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mast-mailbox-receipt-"));
  const accountKeys = ["info", "admin", "newsletter"];
  const accounts = accountKeys.map((accountKey) => ({
    accountKey, address: "private@example.invalid", ok: true, deletedMessages: 0,
    folders: ["trash", "spam"].map((role) => ({ role, mailbox: "private-folder-name", deletedMessages: 0 })),
  }));
  const receipt = (reportedAccounts) => ({
    provider: "one.com", permanent: true, accountsTotal: 3,
    accountsSucceeded: reportedAccounts.filter((account) => account.ok).length,
    ok: reportedAccounts.length === 3 && reportedAccounts.every((account) => account.ok),
    accounts: reportedAccounts,
  });
  let payload;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await listen(server);
  const savedEnv = Object.fromEntries(["AIMS_API_KEY", "MAST_STATE_BACKEND", "STATE_FILE"].map((key) => [key, process.env[key]]));
  try {
    process.env.AIMS_API_KEY = "test-token";
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = path.join(tempDir, "state.json");
    const { runJob, getStatus } = await import(`../src/scheduler.js?mailbox-receipt=${Date.now()}`);
    const job = { ...baseJobs.find((item) => item.id === "onecom-mailbox-cleanup"), url: `http://127.0.0.1:${server.address().port}` };
    const at = new Date("2026-12-28T12:00:00Z");
    const trigger = "scheduled-tick";
    payload = receipt([accounts[0], { ...accounts[1], ok: false, failure: { code: "onecom_imap_failed", stage: "select", retryable: true } }, accounts[2]]);
    const failed = await runJob(job, { at, trigger });
    assert.equal(failed.ok, false);
    const saved = (await getStatus()).state;
    assert.equal(saved.lastRunKeys[job.id], undefined);
    assert.deepEqual(saved.recentResults[0].mailboxCleanupOutcome.accounts[1], {
      accountKey: "admin", ok: false, code: "onecom_imap_failed", stage: "select", retryable: true,
    });
    assert.equal(failed.responsePreview, null);
    assert.doesNotMatch(JSON.stringify(saved.recentResults[0]), /private@example|private-folder-name/);
    const pacingState = { ...saved, recentResults: [{ ...saved.recentResults[0], finishedAt: at.toISOString() }] };
    assert.equal(jobScheduleDue(job, new Date("2026-12-28T12:04:59Z"), pacingState), false);
    assert.equal(jobScheduleDue(job, new Date("2026-12-28T12:05:00Z"), pacingState), true);
    assert.equal(jobScheduleDue(job, new Date("2026-12-28T15:00:00Z"), pacingState), false);

    payload = receipt(accounts);
    const recovered = await runJob(job, { at, trigger });
    assert.equal(recovered.ok, true);
    assert.equal((await getStatus()).state.lastRunKeys[job.id], recovered.runKey);
    assert.deepEqual(JSON.parse(await (await import("node:fs/promises")).readFile(process.env.STATE_FILE, "utf8")).mailboxCleanupLastScheduledRun.mailboxCleanupOutcome.accounts,
      accountKeys.map((accountKey) => ({ accountKey, ok: true, trashDeleted: 0, spamDeleted: 0 })));
    assert.equal((await runJob(job, { at, trigger })).skipped, true);

    for (const [day, rejectedPayload] of [
      ["2027-01-04", receipt(accounts.slice(0, 2))],
      ["2027-01-11", receipt([accounts[0], { ...accounts[1], ok: false, failure: { code: "email_cleanup_special_use_folders_unresolved", retryable: false } }, accounts[2]])],
      ["2027-01-18", receipt([accounts[0], { ...accounts[1], folders: [{ role: "archive", deletedMessages: 0 }, accounts[1].folders[1]] }, accounts[2]])],
    ]) {
      payload = rejectedPayload;
      const rejected = await runJob(job, { at: new Date(`${day}T12:00:00Z`), trigger });
      assert.equal(rejected.ok, false);
      assert.equal((await getStatus()).state.lastRunKeys[job.id], rejected.runKey);
    }
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await close(server);
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Comms Hub full housekeeping stays on day one with a strict response contract", () => {
  const job = baseJobs.find((item) => item.id === "comms-hub-monthly-housekeeping");
  assert.ok(job);
  assert.deepEqual(job.schedule, {
    type: "monthly",
    dayOfMonth: 1,
    time: process.env.MAST_COMMS_HOUSEKEEPING_TIME || "04:00",
    timezone: "Europe/London",
    catchUpMinutes: Number(process.env.MAST_COMMS_HOUSEKEEPING_CATCH_UP_MINUTES || 1200),
  });
  assert.equal(job.targetPath, "/comms-hub/maintenance/run");
  assert.deepEqual(job.body, { confirmation: "run-comms-hub-monthly-housekeeping", dryRun: false });
  assert.equal(job.requestRetries, 0);
  assert.equal(job.consumeFailureWindow, true);
  const stageSet = job.responsePolicy.checks.find((check) => check.type === "arrayKeySetEquals");
  assert.deepEqual(stageSet.values, [
    "retention_policy_health",
    "database_janitor",
    "quarantine_review",
    "private_storage_reconciliation",
    "telemetry",
    "backup_restore_and_rotation",
    "info_mailbox_archive",
  ]);
  assert.equal(isTimedJobDue(job, new Date("2026-08-01T03:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-08-02T03:00:00.000Z")), false);
});

test("Comms Hub quarantine review runs weekly and never requests deletion", () => {
  const job = baseJobs.find((item) => item.id === "comms-hub-weekly-quarantine-review");
  assert.ok(job);
  assert.deepEqual(job.schedule, {
    type: "weekly",
    days: ["saturday"],
    time: process.env.MAST_COMMS_QUARANTINE_REVIEW_TIME || "08:00",
    timezone: "Europe/London",
    catchUpMinutes: Number(process.env.MAST_COMMS_QUARANTINE_REVIEW_CATCH_UP_MINUTES || 720),
  });
  assert.equal(job.targetPath, "/comms-hub/maintenance/quarantine-review");
  assert.deepEqual(job.body, { dryRun: false });
  assert.equal(Object.hasOwn(job.body, "confirmation"), false);
  assert.equal(isTimedJobDue(job, new Date("2026-09-26T07:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-09-27T07:00:00.000Z")), false);
});

test("manual Blotato recovery uses governed schedule routes, never immediate publish", () => {
  const blotatoIds = legacyContentIds.filter((id) => id.startsWith("blotato-") && id.endsWith("-publish"));
  assert.equal(blotatoIds.length, 5);
  for (const id of blotatoIds) {
    const job = baseJobs.find((item) => item.id === id);
    assert.ok(job, `${id} should exist`);
    assert.match(job.targetPath, /^\/blotato\/shorts\/[^/]+\/schedule$/);
    assert.equal(new URL(job.targetUrl).origin, aimsBaseUrl());
    assert.doesNotMatch(job.targetPath, /publish-now/);
  }
});

test("HIVE governance and optimisation schedules are fully wired", () => {
  const expected = new Map([
    ["hive-production-manager-check", ["weekly", "07:00", "/v1/system/production-manager?force_refresh=true"]],
    ["hive-readiness-check", ["weekly", "07:20", "/v1/runtime/readiness"]],
    ["hive-repo-health-check", ["weekly", "07:05", "/v1/system/repo-health"]],
    ["hive-provider-health-check", ["weekly", "07:10", "/v1/providers/health"]],
    ["hive-env-audit", ["weekly", "07:25", "/v1/environment/audit"]],
    ["hive-weekly-lifecycle-report", ["weekly", "18:10", "/v1/system/lifecycle-reports/weekly"]],
   ]);
  for (const [id, [type, time, path]] of expected) {
    const job = baseJobs.find((item) => item.id === id);
    assert.ok(job, `${id} should be scheduled`);
    assert.equal(job.schedule.type, type);
    assert.equal(job.schedule.time, time);
    assert.equal(job.targetPath, path);
    assert.equal(job.authEnv, "HIVE_ADMIN_BEARER_TOKEN");
    assert.deepEqual(job.requiredServices, ["hive"]);
    assert.match(job.targetUrl, /^https:\/\/liable-loreen-jonathanharris-57884580\.koyeb\.app\/v1\//);
    const expectedCatchUp = job.schedule.type === "monthly"
      ? Number(process.env.MAST_HIVE_MONTHLY_CATCH_UP_MINUTES || 1020)
      : (job.schedule.days?.length === 7
        ? Number(process.env.MAST_HIVE_DAILY_CATCH_UP_MINUTES || 180)
        : Number(process.env.MAST_HIVE_WEEKLY_CATCH_UP_MINUTES || 360));
    assert.equal(job.schedule.catchUpMinutes, expectedCatchUp);
  }

  const stats = baseJobs.find((job) => job.id === "hive-optimisation-stats-snapshot");
  assert.equal(stats.schedule.type, "posttrigger");
  assert.equal(stats.schedule.sourceJobId, "hive-monthly-governance-review");
  assert.equal(stats.schedule.delayMinutes, 15);
  assert.equal(stats.targetPath, "/v1/optimisation/stats");

  // MAST owns the schedule and uses only HIVE's D1-claimed async monthly route.
  assert.equal(baseJobs.some((job) => job.id === "hive-ai-council-run"), false);
  const monthlyGovernance = baseJobs.find((job) => job.id === "hive-monthly-governance-review");
  assert.equal(monthlyGovernance.targetPath, "/v1/monthly-review/generate");
  assert.equal(monthlyGovernance.method, "POST");
  assert.equal(monthlyGovernance.requestRetries, 0);
  assert.equal(monthlyGovernance.asyncStatus.statusPath, "/v1/monthly-review/jobs/{id}");
  assert.equal(monthlyGovernance.asyncStatus.statusField, "state.status");
  assert.deepEqual(monthlyGovernance.asyncStatus.successStatuses, ["completed"]);
  assert.deepEqual(monthlyGovernance.asyncStatus.pendingStatuses, ["claimed"]);
  assert.deepEqual(monthlyGovernance.asyncStatus.failureStatuses, ["failed"]);
  assert.equal(baseJobs.some((job) => job.targetPath === "/v1/ai-council/run"), false);

  const productionManager = baseJobs.find((job) => job.id === "hive-production-manager-check");
  assert.deepEqual(
    productionManager.responsePolicy.checks.map((check) => [check.path, check.value]),
    [["state", "GREEN"], ["release_decision", "ALLOW"]],
  );

  const lifecycle = baseJobs.find((job) => job.id === "hive-weekly-lifecycle-report");
  assert.deepEqual(lifecycle.schedule.days, ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
  assert.equal(lifecycle.schedule.catchUpMinutes, Number(process.env.MAST_HIVE_DAILY_CATCH_UP_MINUTES || 180));
  assert.equal(evaluateResponsePolicy(lifecycle.responsePolicy, JSON.stringify({ ok: true })).ok, false);
  assert.equal(evaluateResponsePolicy(lifecycle.responsePolicy, JSON.stringify({
    ok: true, report: { scope: "current_heads_at_observation", evidence_complete: false,
      overall_status: "UNKNOWN", repositories: [] },
  })).ok, false);

  assert.equal(baseJobs.some((job) => job.targetPath?.startsWith("/v1/ai-council")), false);
  assert.equal(baseJobs.some((job) => job.id === "hive-model-registry-snapshot"), false);

  // The retired write-producing jobs must not be accessed as active schedules.
  // Their absence is asserted above; only the read-only snapshot remains.
  const optimisation = baseJobs.find((job) => job.id === "hive-optimisation-stats-snapshot");
  assert.ok(optimisation);
  assert.equal(optimisation.method, "GET");
  assert.equal(optimisation.responsePolicy.checks[0].path, "ok");
});

test("retired HIVE skills endpoints are not scheduled", () => {
  const retired = [
    "hive-skills-integrity-check",
    "hive-skills-duplicates-check",
    "hive-skills-orphans-check",
    "hive-skills-missing-check",
  ];
  for (const id of retired) {
    assert.equal(baseJobs.some((job) => job.id === id), false, `${id} must stay retired`);
  }
  assert.equal(baseJobs.some((job) => String(job.targetPath || "").startsWith("/v1/skills/")), false);
});

test("Friday PM starts the podcast at the configured recovery time while AIMS remains always-on", () => {
  assert.equal(baseJobs.some((job) => job.id === "aims-power-resume-friday-podcast"), false);
  const job = baseJobs.find((item) => item.id === "operation-friday-pm");
  assert.deepEqual(job.schedule.days, ["friday"]);
  assert.equal(job.schedule.time, process.env.MAST_PODCAST_OPERATION_TIME || "07:00");
  assert.equal(job.schedule.catchUpMinutes, Number(process.env.MAST_FRIDAY_PM_OPERATION_CATCH_UP_MINUTES || 180));
  assert.deepEqual(job.requiredServices, ["aims"]);
  assert.equal(job.targetPath, "/ops/run/friday-pm");
  assert.match(job.description, /podcast-only/i);
});

test("Friday podcast starts at 07:00 UK time in GMT and BST", () => {
  const job = baseJobs.find((item) => item.id === "operation-friday-pm");
  // Use the canonical time regardless of optional deployment overrides.
  const scheduled = { ...job, schedule: { ...job.schedule, time: "07:00" } };
  assert.equal(job.schedule.timezone, "Europe/London");
  assert.equal(isTimedJobDue(scheduled, new Date("2026-11-13T06:59:00Z")), false);
  assert.equal(isTimedJobDue(scheduled, new Date("2026-11-13T07:00:00Z")), true);
  // Friday 07:00 BST = Friday 06:00 UTC
  assert.equal(isTimedJobDue(scheduled, new Date("2026-07-10T05:59:00Z")), false);
  assert.equal(isTimedJobDue(scheduled, new Date("2026-07-10T06:00:00Z")), true);
  assert.equal(isTimedJobDue(scheduled, new Date("2026-11-12T01:00:00Z")), false);
  assert.equal(isTimedJobDue(scheduled, new Date("2026-11-13T05:45:00Z")), false);
});

test("Cloudflare website cache purge runs only Monday through Friday", () => {
  const job = baseJobs.find((item) => item.id === "cloudflare-daily-purge");
  assert.deepEqual(job.schedule.days, ["monday", "tuesday", "wednesday", "thursday", "friday"]);
  assert.equal(isTimedJobDue(job, new Date("2026-08-07T01:00:00.000Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-08-08T01:00:00.000Z")), false);
  assert.equal(isTimedJobDue(job, new Date("2026-08-09T01:00:00.000Z")), false);
});

test("website and AIMS audits run on the first and second Fridays outside weekend CI", () => {
  const website = baseJobs.find((job) => job.id === "website-audit-pipeline");
  const aims = baseJobs.find((job) => job.id === "aims-audit-pipeline");
  assert.deepEqual(website.schedule, {
    type: "nth-weekday-monthly", weekday: "friday", occurrence: 1, time: collisionSafeAuditClock(process.env.MAST_WEBSITE_AUDIT_RUN_TIME, "12:00", "19:30"), timezone: "Europe/London", catchUpMinutes: 180,
  });
  assert.deepEqual(aims.schedule, {
    type: "nth-weekday-monthly", weekday: "friday", occurrence: 2, time: collisionSafeAuditClock(process.env.MAST_AIMS_AUDIT_RUN_TIME, "18:00", "19:30"), timezone: "Europe/London", catchUpMinutes: 180,
  });
  assert.equal(website.targetPath, "/audits/monthly/website");
  assert.equal(aims.targetPath, "/audits/monthly/aims");
  assert.equal(aims.asyncStatus.statusPath, "/audits/content-master/jobs/{id}");
  assert.equal(website.asyncStatus.statusPath, "/audits/website/jobs/{id}");
  // 7 and 14 August 2026 are the first and second Fridays; BST is UTC+1.
  assert.equal(isTimedJobDue(website, new Date("2026-08-07T18:30:00.000Z")), true);
  assert.equal(isTimedJobDue(website, new Date("2026-08-07T21:29:00.000Z")), true);
  assert.equal(isTimedJobDue(website, new Date("2026-08-07T21:30:00.000Z")), false);
  assert.equal(isTimedJobDue(website, new Date("2026-08-08T18:30:00.000Z")), false);
  assert.equal(isTimedJobDue(aims, new Date("2026-08-14T18:30:00.000Z")), true);
  assert.equal(isTimedJobDue(aims, new Date("2026-08-07T18:30:00.000Z")), false);
});

test("next-run calculation handles London DST without minute-by-minute horizon scanning", () => {
  const website = baseJobs.find((job) => job.id === "website-audit-pipeline");
  assert.equal(nextRunForJob(website, new Date("2026-07-31T12:00:00.000Z")), "2026-08-07T18:30:00.000Z");
  const weekly = {
    id: "dst-weekly",
    schedule: { type: "weekly", days: ["monday"], time: "06:00", timezone: "Europe/London", catchUpMinutes: 0 },
  };
  assert.equal(nextRunForJob(weekly, new Date("2026-10-24T12:00:00.000Z")), "2026-10-26T06:00:00.000Z");
});

test("next-run calculation returns the next catch-up minute when already inside a due window", () => {
  const job = {
    id: "catch-up",
    schedule: { type: "weekly", days: ["monday"], time: "09:00", timezone: "Europe/London", catchUpMinutes: 120 },
  };
  assert.equal(nextRunForJob(job, new Date("2026-08-03T08:30:15.000Z")), "2026-08-03T08:32:00.000Z");
});

test("first-Friday website audit wakes RAMS at 19:00 while AIMS stays online", () => {
  assert.equal(baseJobs.some((job) => job.id === "aims-power-resume-website-audit"), false);
  const wake = baseJobs.find((job) => job.id === "rams-power-resume-website-audit");
  assert.deepEqual(wake.schedule, {
    type: "nth-weekday-monthly", weekday: "friday", occurrence: 1, time: collisionSafeAuditClock(process.env.MAST_WEBSITE_AUDIT_WAKE_TIME, "11:30", "19:00"), timezone: "Europe/London", catchUpMinutes: 120,
  });
  assert.equal(isTimedJobDue(wake, new Date("2026-08-07T18:00:00.000Z")), true);
});


test("second-Friday AIMS audit wake and run have catch-up protection", () => {
  const audit = baseJobs.find((job) => job.id === "aims-audit-pipeline");
  assert.equal(audit.schedule.time, process.env.MAST_AIMS_AUDIT_RUN_TIME || "19:30");
  assert.equal(audit.schedule.catchUpMinutes, Number(process.env.MAST_AIMS_AUDIT_RUN_CATCH_UP_MINUTES || 180));
  assert.equal(baseJobs.some((job) => job.id === "aims-power-resume-aims-audit"), false);
  const wake = baseJobs.find((job) => job.id === "rams-power-resume-aims-audit");
  assert.equal(wake.schedule.time, collisionSafeAuditClock(process.env.MAST_AIMS_AUDIT_WAKE_TIME, "17:45", "19:00"));
  assert.equal(wake.schedule.catchUpMinutes, Number(process.env.MAST_AIMS_AUDIT_WAKE_CATCH_UP_MINUTES || 120));
});

test("website audit pretriggers run after the 19:00 wake", () => {
  const stages = Object.fromEntries(pretriggerJobs
    .filter((job) => job.sourceJobId === "website-audit-pipeline")
    .map((job) => [job.pretriggerStage, job.pretriggerOffsetMinutes]));
  assert.deepEqual(stages, { health: 20, preflight: 15, warmup: 10 });
});

test("second-Friday audit probes follow RAMS wake, never its standby period", () => {
  const stages = Object.fromEntries(pretriggerJobs
    .filter(job => job.sourceJobId === "aims-audit-pipeline")
    .map(job => [job.pretriggerStage, job.pretriggerOffsetMinutes]));
  assert.deepEqual(stages, { health: 20, preflight: 15, warmup: 10 });
  const audit = baseJobs.find(job => job.id === "aims-audit-pipeline");
  const wake = baseJobs.find(job => job.id === "rams-power-resume-aims-audit");
  const minutes = clock => {
    const [hours, mins] = clock.split(":").map(Number);
    return hours * 60 + mins;
  };
  for (const offset of Object.values(stages)) {
    assert.ok(minutes(audit.schedule.time) - offset > minutes(wake.schedule.time));
  }
});

test("website audit dispatch requires both AIMS and RAMS readiness", () => {
  const website = baseJobs.find((job) => job.id === "website-audit-pipeline");
  assert.deepEqual(website.requiredServices, ["aims", "rams"]);
  assert.equal(requiredServicesReady(website, { services: { aims: { state: "starting" }, rams: { state: "online" } } }), false);
  assert.equal(requiredServicesReady(website, { services: { aims: { state: "online" }, rams: { state: "offline" } } }), false);
  assert.equal(requiredServicesReady(website, { services: { aims: { state: "online" }, rams: { state: "online" } } }), true);
});

test("schedule eligibility remains visible even when the lifecycle ledger is stale", () => {
  const website = baseJobs.find((job) => job.id === "website-audit-pipeline");
  const at = new Date("2026-08-07T18:30:00.000Z");
  const staleState = { lastRunKeys: {}, intervalLastRunAt: {}, services: { aims: { state: "offline" } } };
  assert.equal(jobScheduleDue(website, at, staleState), true);
  assert.equal(requiredServicesReady(website, staleState), false);
});

test("resume jobs are prioritised before audit work and pause jobs", () => {
  assert.equal(dueJobPriority({ lifecycle: { action: "resume" } }), 0);
  assert.equal(dueJobPriority({ group: "audits" }), 1);
  assert.ok(dueJobPriority({ group: "operations" }) < dueJobPriority({ group: "operations-backstop" }));
  assert.ok(dueJobPriority({ group: "blotato-recovery" }) < dueJobPriority({ group: "kdp" }));
  assert.equal(dueJobPriority({ lifecycle: { action: "pause" } }), 2);
});

test("audit RAMS rebuild routes are manual because AIMS owns sequencing", () => {
  for (const id of ["rams-rebuild-on-brand", "rams-report-on-brand-latest"]) {
    const job = baseJobs.find((item) => item.id === id);
    assert.equal(job.schedule.type, "manual");
  }
});

test("AIMS lifecycle health derives from the canonical AIMS origin", () => {
  const previous = process.env.AIMS_BASE_URL;
  try {
    process.env.AIMS_BASE_URL = "https://replacement.example///";
    assert.equal(serviceHealthUrl("aims"), "https://replacement.example/livez");
  } finally {
    if (previous === undefined) delete process.env.AIMS_BASE_URL;
    else process.env.AIMS_BASE_URL = previous;
  }
});

test("HIVE lifecycle health uses the direct backend rather than the UI origin", () => {
  const previous = process.env.HIVE_HEALTH_URL;
  delete process.env.HIVE_HEALTH_URL;
  try {
    assert.equal(serviceHealthUrl("hive"), "https://liable-loreen-jonathanharris-57884580.koyeb.app/livez");
  } finally {
    if (previous === undefined) delete process.env.HIVE_HEALTH_URL;
    else process.env.HIVE_HEALTH_URL = previous;
  }
});


test("AIMS and HIVE have no scheduled standby jobs", () => {
  assert.equal(baseJobs.some((job) => job.group === "power-aims"), false);
  assert.equal(baseJobs.some((job) => job.group === "power-hive"), false);
});

test("operation windows do not multiply into per-task pretriggers", () => {
  assert.equal(pretriggerJobs.some((job) => operationIds.includes(job.sourceJobId)), false);
  assert.equal(jobs.filter((job) => job.group === "operations").length, 6);
});

test("HIVE and RAMS governance controls remain present", () => {
  assert.ok(baseJobs.some((job) => job.id === "hive-readiness-check"));
  assert.ok(baseJobs.some((job) => job.id === "rams-readiness"));
  assert.ok(baseJobs.some((job) => job.id === "website-audit-pipeline"));
  assert.ok(baseJobs.some((job) => job.id === "aims-audit-pipeline"));
});

test("only the owner-authorised date-bound Website 170 audit is added; monthly schedules stay intact", () => {
  const oneOffAudits = baseJobs.filter((job) => job.group === "audits" && job.schedule.type === "once");
  assert.deepEqual(oneOffAudits.map(job => job.id), ["website-170-acceptance-2026-12-13"]);
  const job = oneOffAudits[0];
  assert.deepEqual(job.schedule, { type: "once", date: "2026-12-13", time: "08:00", timezone: "Europe/London", catchUpMinutes: 60 });
  assert.equal(job.targetPath, "/audits/website/run");
  assert.equal(job.authEnv, "AIMS_API_KEY");
  assert.deepEqual(job.requiredServices, ["aims", "rams"]);
  assert.equal(job.executionLane, "aims-heavy");
  assert.equal(job.nonBlocking, true);
  assert.equal(job.requestRetries, 0);
  assert.equal(job.consumeFailureWindow, true);
  assert.equal(job.monthlyAuditKind, undefined);
  assert.equal(job.body.sessionId, "AUD-WEBSITE-issue-170-2026-12-13");
  const at = new Date("2026-12-13T08:00:00Z");
  const receipt = { month: "2026-12", sessionId: "monthly-session", ramsRunId: "verified-rams-run" };
  const incomplete = { completedMonthlyAudits: { website: receipt }, lastRunKeys: {}, recentResults: [] };
  const complete = { ...incomplete, completedMonthlyAudits: { website: receipt, content: { ...receipt, sessionId: "content-session" } } };
  assert.equal(oneOffAuditAdmissionReason(job, at, incomplete), "monthly-audits-not-verified-complete");
  assert.equal(jobScheduleDue(job, at, incomplete), false);
  assert.equal(jobScheduleDue(job, at, complete), true);
  for (const date of ["2026-12-12T08:00:00Z", "2026-12-13T07:59:59Z", "2026-12-13T09:00:00Z", "2026-12-14T08:00:00Z", "2027-12-13T08:00:00Z"]) {
    assert.equal(jobScheduleDue(job, new Date(date), complete), false);
  }
  const runKey = buildRunKey(job, at, complete);
  assert.equal(runKey, buildRunKey(job, new Date("2026-12-13T08:45:00Z"), complete));
  assert.equal(jobScheduleDue(job, at, { ...complete, lastRunKeys: { [job.id]: runKey } }), false);
  const wake = baseJobs.find(candidate => candidate.oneOffAuditRole === "wake");
  const pause = baseJobs.find(candidate => candidate.oneOffAuditRole === "pause");
  if (wake) {
    assert.equal(oneOffAuditAdmissionReason(wake, new Date("2026-12-13T07:30:00Z"), incomplete), "monthly-audits-not-verified-complete");
    assert.equal(oneOffAuditAdmissionReason(wake, new Date("2026-12-13T07:30:00Z"), complete), null);
  }
  if (pause) {
    const finished = { ...complete, recentResults: [{ job: job.id, ok: true, finishedAt: "2026-12-13T11:00:00Z" }] };
    assert.equal(oneOffAuditAdmissionReason(pause, new Date("2026-12-13T12:00:00Z"), finished), null);
    assert.equal(oneOffAuditAdmissionReason(pause, new Date("2026-12-14T04:00:00Z"), finished), "outside-one-off-audit-pause-window");
  }
  const governedRecoveries = ["aims-audit-recovery-pipeline", "website-audit-recovery-pipeline"];
  const allowedRecoveryJobs = governedRecoveries.flatMap((id) => [
    id, `rams-power-resume-${id}`, `rams-power-pause-after-${id}`,
  ]);
  assert.deepEqual(baseJobs.filter((job) => /recovery|2026-08-03/.test(job.id)).map((job) => job.id).sort(),
    allowedRecoveryJobs.sort());
  assert.deepEqual([...new Set(pretriggerJobs.filter((job) =>
    /recovery|2026-08-03/.test(job.sourceJobId || job.id)).map((job) => job.sourceJobId))].sort(), governedRecoveries);
});

test("monthly HIVE repository refresh is independent of audit success and awaits Intelligence", () => {
  const job = baseJobs.find((item) => item.id === "hive-repositories-monthly-refresh");
  assert.ok(job, "monthly repository refresh should be scheduled");
  assert.deepEqual(job.schedule, {
    type: "nth-weekday-monthly",
    weekday: "saturday", occurrence: 2, time: "19:00",
    timezone: "Europe/London",
    catchUpMinutes: Number(process.env.MAST_HIVE_MONTHLY_CATCH_UP_MINUTES || 1020),
  });
  assert.equal(job.method, "POST");
  assert.equal(job.targetPath, "/v1/repositories/refresh-all");
  assert.equal(job.authEnv, "HIVE_ADMIN_BEARER_TOKEN");
  assert.deepEqual(job.requiredServices, ["hive"]);
  assert.equal(job.requestRetries, 0);
  assert.equal(job.consumeFailureWindow, true);
  assert.equal(job.asyncStatus.responseIdField, "job_id");
  assert.equal(job.asyncStatus.statusPath, "/v1/repositories/refresh-jobs/{id}");
  assert.equal(job.asyncStatus.statusField, "status");
  assert.deepEqual(job.asyncStatus.successStatuses, ["completed"]);
  assert.deepEqual(job.asyncStatus.pendingStatuses, ["accepted", "running"]);
  assert.deepEqual(job.asyncStatus.failureStatuses, ["completed-with-failures", "failed"]);
  assert.deepEqual(HIVE_GOVERNED_REPOSITORIES, [
    "SAGE", "HIVE", "HIVE-UI", "AIMS", "AIMS-UI", "RAMS", "MAST", "IRS", "Website",
  ]);
  const terminalChecks = job.asyncStatus.terminalResponsePolicy.checks;
  assert.ok(terminalChecks.some((check) => check.type === "equals" && check.path === "repository_count" && check.value === 9));
  assert.ok(terminalChecks.some((check) => check.type === "equals" && check.path === "completed_count" && check.value === 9));
  assert.ok(terminalChecks.some((check) => check.type === "equals" && check.path === "failed_count" && check.value === 0));
  const catalogueCheck = terminalChecks.find((check) => check.type === "arrayKeySetEquals");
  assert.deepEqual(catalogueCheck.values, HIVE_GOVERNED_REPOSITORIES);
});


test("HIVE missing snapshot bootstrap is idempotent, independent and bounded", () => {
  const bootstrap = baseJobs.find((job) => job.id === "hive-repository-snapshot-bootstrap");
  assert.ok(bootstrap);
  assert.equal(bootstrap.group, "hive-repositories");
  assert.deepEqual(bootstrap.schedule.days, ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
  assert.equal(bootstrap.schedule.type, "weekly");
  assert.equal(bootstrap.schedule.time, "08:05");
  assert.equal(bootstrap.targetPath, "/v1/repositories/refresh-all?missing_only=true&recover_overdue=true");
  assert.equal(bootstrap.authEnv, "HIVE_ADMIN_BEARER_TOKEN");
  assert.deepEqual(bootstrap.requiredServices, ["hive"]);
  assert.equal(bootstrap.requestRetries, 0);
  assert.equal(bootstrap.consumeFailureWindow, true);
  assert.equal(bootstrap.asyncStatus.responseIdField, "job_id");
  assert.deepEqual(bootstrap.asyncStatus.successStatuses, ["completed"]);
  assert.deepEqual(bootstrap.asyncStatus.failureStatuses, ["completed-with-failures", "failed"]);
  assert.equal(bootstrap.asyncStatus.terminalResponsePolicy.checks[0].path, "ok");
});

test("AI Edge newsletter promotion runs independently on Monday Wednesday Friday", () => {
  const expected = ["monday", "wednesday", "friday"];
  const items = baseJobs.filter((job) => job.group === "zernio-newsletter");
  assert.equal(items.length, 3, "exactly three weekly promotions; no daily advertising flood");
  for (const day of expected) {
    const job = items.find((item) => item.id === "zernio-newsletter-promo-" + day);
    assert.ok(job, "missing newsletter job for " + day);
    assert.equal(job.targetPath, "/zernio/newsletter/promo");
    assert.deepEqual(job.schedule.days, [day]);
    assert.equal(job.schedule.time, "11:15");
    assert.equal(job.schedule.timezone, "Europe/London");
    assert.equal(job.schedule.catchUpMinutes, 150);
    assert.equal(job.authEnv, "AIMS_API_KEY");
    assert.deepEqual(job.requiredServices, ["aims"]);
    assert.equal(job.requestRetries, 0);
    assert.deepEqual(job.body, { weekday: day, dryRun: false }, "AIMS owns the publish-time mapping");
    assert.equal(job.asyncStatus.statusPath, "/zernio/jobs/newsletter-promo/{id}");
    assert.equal(job.nonBlocking, true);
    assert.match(job.description, /previous day's dispatched issue/);
    assert.match(job.description, /AIMS-owned publish slot/);
    const operation = baseJobs.find((item) => item.id === `operation-${day}-am`);
    assert.ok(operation, `missing scheduled ${day} AIMS content operation`);
    assert.equal(operation.schedule.type, "weekly");
    assert.deepEqual(operation.schedule.days, [day]);
    assert.equal(operation.targetPath, `/ops/run/${day}-am`);
    assert.match(operation.description, /all weekday content preparation/);
    const dayDate = { monday: "2026-11-16", wednesday: "2026-11-18", friday: "2026-11-20" }[day];
    assert.equal(isTimedJobDue(job, new Date(dayDate + "T11:15:00Z")), true);
    assert.equal(isTimedJobDue(job, new Date(dayDate + "T13:46:00Z")), false, "the 150-minute catch-up window has closed");
    assert.equal(isTimedJobDue(job, new Date(dayDate + "T16:30:00Z")), false);
    assert.equal(isTimedJobDue(job, new Date("2026-11-17T11:15:00Z")), false);
  }
  assert.equal(baseJobs.find((job) => job.id === "zernio-thursday").schedule.type, "manual");
  assert.ok(baseJobs.find((job) => job.id === "operation-thursday-am"), "existing Thursday podcast promotion operation remains");
});

test("AI Edge promotion terminal policy matches AIMS confirmation and duplicate responses", () => {
  const job = baseJobs.find((item) => item.id === "zernio-newsletter-promo-monday");
  const policy = job.asyncStatus.terminalResponsePolicy;
  const evaluate = (result) => evaluateResponsePolicy(policy, JSON.stringify({ result }));

  assert.equal(evaluate({ ok: true, scheduled: true, confirmed: true, dryRun: false, scheduleVerification: { matchesOriginalTime: true } }).ok, true);
  assert.equal(evaluate({ ok: true, scheduled: false, confirmed: true, duplicatePrevented: true, scheduleVerification: { matchesOriginalTime: true } }).ok, true,
    "an already-confirmed duplicate slot is successful");
  assert.equal(evaluate({ ok: true, scheduled: false, confirmed: false, duplicatePrevented: true }).ok, false,
    "an in-progress duplicate is not yet a confirmed schedule");
  assert.equal(evaluate({ ok: true, scheduled: false, confirmed: false, dryRun: true }).ok, false,
    "a dry run is not a live schedule");
  assert.equal(evaluate({ ok: true, scheduled: true }).ok, false,
    "missing confirmation must fail closed");
});


test("legacy Koyeb Friday audit settings migrate safely without overriding new operator choices", () => {
  assert.equal(collisionSafeAuditClock("", "12:00", "19:30"), "19:30");
  assert.equal(collisionSafeAuditClock("12:00", "12:00", "19:30"), "19:30");
  assert.equal(collisionSafeAuditClock("18:00", "18:00", "19:30"), "19:30");
  assert.equal(collisionSafeAuditClock("11:30", "11:30", "19:00"), "19:00");
  assert.equal(collisionSafeAuditClock("20:15", "12:00", "19:30"), "20:15");
});


test("rate limited scheduler requests do not retry immediately", async () => {
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls += 1;
    res.writeHead(429, { "Retry-After": "900" });
    res.end("rate limited");
  });
  await listen(server);
  try {
    const response = await fetchWithRetry(
      `http://127.0.0.1:${server.address().port}/`,
      { method: "GET" },
      { requestRetries: 2, requestTimeoutMs: 2000, requestRetryBaseMs: 1 },
    );
    assert.equal(response.status, 429);
    await response.text();
    assert.equal(calls, 1);
  } finally {
    await close(server);
  }
});

test("durable recovery respects Retry-After and existing backoff", () => {
  const now = Date.parse("2026-11-30T10:00:00Z");
  const response = new Response(null, { status: 429, headers: { "Retry-After": "900" } });
  const deadline = retryNotBefore(response, now);
  assert.equal(deadline, "2026-11-30T10:15:00.000Z");
  const job = { id: "rate-limit-test" };
  const runKey = "test";
  const state = { recentResults: [resultSummary({ job: job.id, runKey, ok: false,
    finishedAt: new Date(now).toISOString(), retryNotBefore: deadline })] };
  assert.equal(state.recentResults[0].retryNotBefore, deadline);
  assert.equal(failedWindowRetryEligible(job, runKey, new Date(now + 600000), state), false);
  assert.equal(failedWindowRetryEligible(job, runKey, new Date(now + 900000), state), true);
  const dateResponse = new Response(null, { status: 429,
    headers: { "Retry-After": "Mon, 30 Nov 2026 10:15:00 GMT" } });
  assert.equal(retryNotBefore(dateResponse, now), deadline);
});

test("MAST retains a social provider failure code rather than an accepted HTTP status", () => {
  const failure = resultSummary({
    job: "blotato-friday-pm-backstop", group: "blotato-recovery", ok: false, status: 202,
    asyncJob: {
      status: "failed", asyncId: "exact-slot", phase: "rendered-quality-failed",
      error: { code: "blotato-rendered-quality-rejected", message: "Do not copy detailed provider text into summary." },
    },
  });
  assert.equal(failure.status, 202);
  assert.equal(failure.asyncPhase, "rendered-quality-failed");
  assert.equal(failure.socialFailureCode, "blotato-rendered-quality-rejected");
  assert.equal(failure.errorMessage, "blotato-rendered-quality-rejected");
  assert.equal(resultSummary({ group: "zernio-editorial", ok: false,
    asyncJob: { error: { code: "zernio-schedule-reconciliation-required" } },
  }).socialFailureCode, "zernio-schedule-reconciliation-required");
  assert.equal(resultSummary({ group: "zernio-editorial", ok: true, asyncJob: { phase: "published" } }).socialFailureCode, undefined);
});


test("last Blotato AM admission closes at 09:00, with observation ending at the provider cutoff", () => {
  const job = baseJobs.find(candidate => candidate.id === "blotato-weekday-am-late-backstop");
  assert.equal(isTimedJobDue(job, new Date("2026-12-17T08:59:59Z")), true);
  assert.equal(isTimedJobDue(job, new Date("2026-12-17T09:00:00Z")), false);
  const publishedCutoff = asyncObservationBudget(job, new Date("2026-12-17T10:14:00Z"));
  assert.deepEqual(publishedCutoff, { bounded: true, timeoutMs: 60000 });
});

test("retains weekly reflection receipt and disabled-ledger outcome in durable scheduler summaries", () => {
  const job = "comms-hub-weekly-intelligence-reflection";
  for (const outcome of [
    { type: "weeklyIntelligenceReflection", state: "ledger_disabled" },
    { type: "weeklyIntelligenceReflection", state: "report_required_ledger_disabled" },
    { type: "weeklyIntelligenceReflection", state: "reused", weekKey: "2026-W51", reportId: "rfl_0123456789abcdefghjkmnpqrs" },
  ]) {
    assert.deepEqual(resultSummary({ job, responsePolicy: { observations: [outcome] } }).reflectionOutcome, outcome);
  }
  assert.equal(resultSummary({ job }).reflectionOutcome, null);
  assert.equal(resultSummary({ job: "unrelated-job" }).reflectionOutcome, undefined);
});

test("early Blotato AM backstops leave the existing late admission its full London window", () => {
  for (const [id, day] of [
    ["blotato-weekday-am-backstop", "2026-12-17"],
    ["blotato-friday-am-backstop", "2026-12-18"],
  ]) {
    const early = baseJobs.find(job => job.id === id);
    const late = baseJobs.find(job => job.id === "blotato-weekday-am-late-backstop");
    assert.equal(isTimedJobDue(early, new Date(`${day}T08:19:59Z`)), true);
    assert.equal(isTimedJobDue(late, new Date(`${day}T08:35:00Z`)), true);
    assert.equal(isTimedJobDue(late, new Date(`${day}T09:00:00Z`)), false);
    assert.equal(early.executionLane, late.executionLane, "the existing admissions must stay serial");
    assert.deepEqual(asyncObservationBudget(early, new Date(`${day}T08:19:59Z`)), { bounded: true, timeoutMs: 781000 });
    assert.equal(asyncObservationBudget(early, new Date(`${day}T08:33:00Z`)).timeoutMs, 0);
    assert.equal(asyncObservationBudget(late, new Date(`${day}T10:14:00Z`)).timeoutMs, 60000);
  }
});

for (const stalledAt of ["admission", "status"]) {
  test(`late AM backstop reuses the exact slot after a stalled early ${stalledAt} body`, { timeout: 5000 }, async t => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "mast-am-handoff-"));
    const settings = { MAST_STATE_BACKEND: "local", STATE_FILE: path.join(temp, "state.json"), AIMS_API_KEY: "test-token" };
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
    const sessionId = "BLT-reality-check-2026-12-17-am";
    const complete = ["instagram", "facebook", "tiktok", "youtube"].map(platform =>
      ({ platform, confirmed: true, postSubmissionId: `${platform}-exact-slot` }));
    const postJobs = [];
    let pollGets = 0;
    let paidRenders = 0;
    let stalledBodyReached = false;
    const server = http.createServer((req, res) => {
      if (req.method === "POST") {
        postJobs.push(req.headers["x-trigger-job"]);
        // The real AIMS route owns this idempotent paid render. The mock
        // models the same retained slot for two already-existing admissions.
        if (postJobs.length === 1) paidRenders += 1;
        res.writeHead(202, { "content-type": "application/json" });
        if (stalledAt === "admission" && postJobs.length === 1) {
          stalledBodyReached = true;
          res.write('{"sessionId":');
          return;
        }
        return res.end(JSON.stringify({ sessionId, duplicatePrevented: postJobs.length === 2 }));
      }
      assert.equal(req.url, `/blotato/jobs/${sessionId}`);
      pollGets += 1;
      res.writeHead(200, { "content-type": "application/json" });
      if (stalledAt === "status" && pollGets === 1) {
        stalledBodyReached = true;
        res.write('{"job":');
        return;
      }
      res.end(JSON.stringify({ job: { status: "completed", result: { ok: true, posts: complete } } }));
    });
    await listen(server);
    Object.assign(process.env, settings);
    try {
      const { runJob } = await import(`../src/scheduler.js?early-handoff=${stalledAt}`);
      const local = id => {
        const job = baseJobs.find(candidate => candidate.id === id);
        const url = `http://127.0.0.1:${server.address().port}${job.targetPath}`;
        return { ...job, url, targetUrl: url };
      };
      const early = local("blotato-weekday-am-backstop");
      const late = local("blotato-weekday-am-late-backstop");
      // Keep the actual clock near the early observer's handoff so a real
      // hung HTTP body reaches the London cutoff quickly in the fixture.
      t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-17T08:32:59.500Z") });
      const earlyAt = new Date("2026-12-17T08:19:59Z");
      const first = await runJob(early, { at: earlyAt });
      assert.equal(stalledBodyReached, true);
      assert.equal(first.ok, null);
      assert.equal(first.pending, true);
      assert.equal(resultSummary(first).skipped, true);
      assert.equal(first.reason, stalledAt === "admission" ? "async-admission-unverified" : "async-observation-timeout");
      assert.equal((await runJob(early, { at: earlyAt })).skipped, true);
      const lateAt = new Date("2026-12-17T08:35:00Z");
      t.mock.timers.setTime(lateAt.getTime());
      assert.equal(isTimedJobDue(late, lateAt), true);
      const second = await runJob(late, { at: lateAt });
      assert.equal(second.ok, true);
      assert.equal(second.asyncJob.asyncId, sessionId);
      assert.deepEqual(postJobs, [early.id, late.id]);
      assert.equal(paidRenders, 1);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      server.closeAllConnections();
      await close(server);
      await rm(temp, { recursive: true, force: true });
    }
  });
}
