import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("MAST defers distinct heavy jobs on the same execution lane while independent services run", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "mast-lane-"));
  const previousBackend = process.env.MAST_STATE_BACKEND;
  const previousFile = process.env.STATE_FILE;
  process.env.MAST_STATE_BACKEND = "local";
  process.env.STATE_FILE = path.join(temp, "state.json");
  let releaseSlow, notifyStarted;
  const entered = new Promise(resolve => { notifyStarted = resolve; });
  let slowRequests = 0, fastRequests = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/slow") {
      slowRequests++;
      releaseSlow = () => res.end(JSON.stringify({ ok: true }));
      notifyStarted();
    } else {
      fastRequests++;
      res.end(JSON.stringify({ ok: true }));
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { runJob } = await import(`../src/scheduler.js?execution-lane=${Date.now()}`);
    const host = `http://127.0.0.1:${server.address().port}`;
    const schedule = { type: "manual" };
    const create = (id, lane, endpoint) => ({
      id, group: "test", method: "GET", schedule,
      url: host + endpoint, targetPath: endpoint, requiredServices: [],
      requestRetries: 0, executionLane: lane,
    });
    const date = new Date("2026-11-17T12:00:00Z");
    const active = runJob(create("heavy-a", "aims-heavy", "/slow"), { at: date, force: true });
    await entered;
    const blocked = await runJob(create("heavy-b", "aims-heavy", "/fast"), { at: date, force: true });
    assert.equal(blocked.skipped, true);
    assert.equal(blocked.pending, true);
    assert.equal(blocked.reason, "execution-lane-busy");
    assert.equal(blocked.activeJob, "heavy-a");
    assert.equal(fastRequests, 0, "blocked work must make no network request");
    const independent = await runJob(create("hive-check", null, "/fast"), { at: date, force: true });
    assert.equal(independent.ok, true);
    assert.equal(fastRequests, 1);
    releaseSlow();
    releaseSlow = null;
    const first = await active;
    assert.equal(first.ok, true);
    const afterRelease = await runJob(create("heavy-b", "aims-heavy", "/fast"), { at: date, force: true });
    assert.equal(afterRelease.ok, true);
    assert.equal(fastRequests, 2);
    assert.equal(slowRequests, 1);
  } finally {
    if (releaseSlow) releaseSlow();
    await new Promise(resolve => server.close(resolve));
    if (previousBackend === undefined) delete process.env.MAST_STATE_BACKEND;
    else process.env.MAST_STATE_BACKEND = previousBackend;
    if (previousFile === undefined) delete process.env.STATE_FILE;
    else process.env.STATE_FILE = previousFile;
    await rm(temp, { recursive: true, force: true });
  }
});

test("every weekday heavy primary launch gets an explicit lane and no same-minute collision", async () => {
  const { baseJobs } = await import("../src/jobs.js");
  const weekdayNames = ["monday", "tuesday", "wednesday", "thursday", "friday"];
  for (const day of weekdayNames) {
    const regular = baseJobs.filter(job =>
      job.executionLane === "aims-heavy" && job.schedule?.type === "weekly" &&
      job.schedule.days?.includes(day));
    const byTime = new Map();
    for (const job of regular) {
      const key = job.schedule.time;
      assert.equal(byTime.has(key), false,
        `same-minute heavy work ${day} ${key}: ${byTime.get(key)} and ${job.id}`);
      byTime.set(key, job.id);
    }
  }
  const am = baseJobs.find(j => j.id === "blotato-weekday-am-backstop");
  const friday = baseJobs.find(j => j.id === "blotato-friday-am-backstop");
  assert.equal(am.schedule.days.includes("friday"), false);
  assert.deepEqual(friday.schedule.days, ["friday"]);
  const audits = baseJobs.filter(j => ["website-audit-pipeline", "aims-audit-pipeline"].includes(j.id));
  for (const j of audits) {
    assert.equal(j.executionLane, "aims-heavy");
    assert.equal(j.schedule.time, "19:30");
  }
});

test("a stalled morning operation cannot consume the Blotato recovery window", { timeout: 5000 }, async () => {
  const { baseJobs } = await import("../src/jobs.js");
  const temp = await mkdtemp(path.join(os.tmpdir(), "mast-blotato-lane-"));
  const settings = { MAST_STATE_BACKEND: "local", STATE_FILE: path.join(temp, "state.json"), AIMS_API_KEY: "test-key" };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  const requests = [];
  let entered, release, active;
  const started = new Promise(resolve => { entered = resolve; });
  const sessionId = "BLT-reality-check-2026-12-17-am";
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/ops/run/thursday-am") {
      res.writeHead(202);
      res.end(JSON.stringify({ job: { id: "thursday-test" } }));
    } else if (req.url === "/ops/jobs/thursday-test") {
      release = () => res.end(JSON.stringify({ job: { status: "completed", failures: 0 } }));
      entered();
    } else if (req.method === "POST" && req.url === "/blotato/autoshorts/schedule") {
      res.writeHead(202);
      res.end(JSON.stringify({ sessionId, duplicatePrevented: true, started: false }));
    } else if (req.url === `/blotato/jobs/${sessionId}`) {
      const posts = ["instagram", "facebook", "tiktok", "youtube"].map(platform =>
        ({ platform, confirmed: true, postSubmissionId: `${platform}-exact-slot` }));
      res.end(JSON.stringify({ job: { status: "completed", result: { ok: true, posts } } }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  Object.assign(process.env, settings);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { runJob } = await import(`../src/scheduler.js?blotato-isolation=${Date.now()}`);
    const local = id => {
      const job = baseJobs.find(item => item.id === id);
      const url = `http://127.0.0.1:${server.address().port}${job.targetPath}`;
      if (!job.asyncStatus) return { ...job, url, targetUrl: url, requiredServices: [] };
      // The retained test fixture represents London 07:50, not today's wall clock.
      const { pollUntilLocalTime, ...asyncStatus } = job.asyncStatus;
      return { ...job, url, targetUrl: url, asyncStatus, requiredServices: [] };
    };
    active = runJob(local("operation-thursday-am"), { at: new Date("2026-12-17T04:00:00Z") });
    await Promise.race([started, active.then(() => assert.fail("operation settled before the recovery fixture began"))]);
    const result = await runJob(local("blotato-weekday-am-backstop"), { at: new Date("2026-12-17T07:50:00Z") });
    assert.equal(result.ok, true, result.reason || result.errorMessage);
    assert.equal(result.asyncJob.asyncId, sessionId);
    assert.deepEqual(requests, [
      "POST /ops/run/thursday-am",
      "GET /ops/jobs/thursday-test",
      "POST /blotato/autoshorts/schedule",
      `GET /blotato/jobs/${sessionId}`,
    ]);
    assert.equal(new Set(baseJobs.filter(j => j.group === "blotato-recovery").map(j => j.executionLane)).size, 1);
    release();
    release = undefined;
    assert.equal((await active).ok, true);
  } finally {
    release?.();
    await active?.catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(temp, { recursive: true, force: true });
  }
});
