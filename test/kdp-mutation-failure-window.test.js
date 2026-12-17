import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseJobs } from "../src/jobs.js";

test("mutation-capable KDP lanes are one-shot per window, not read-only audit or research", () => {
  const kdp = baseJobs.filter(job => job.group === "kdp");
  for (const job of kdp.filter(job => /^(?:kdp-uk-royalty-floor-|kdp-print-pricing-|kdp-update-verification-)|^kdp-print-production$/.test(job.id))) {
    assert.equal(job.requestRetries, 0, job.id);
    assert.equal(job.consumeFailureWindow, true, job.id);
  }
  for (const job of kdp.filter(job => ["kdp-print-preflight", "kdp-weekly-audit", "kdp-weekly-metadata-sync", "kdp-weekly-research"].includes(job.id))) {
    assert.equal(job.consumeFailureWindow, false, job.id);
  }
});

test("KDP terminal failures do not resubmit a durable slot; completion is separate from write evidence", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mast-kdp-mutation-"));
  const saved = { backend: process.env.MAST_STATE_BACKEND, file: process.env.STATE_FILE };
  const posts = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      posts.push(req.url);
      res.writeHead(202);
      res.end(JSON.stringify({ sessionId: "worker-session-" + posts.length }));
      return;
    }
    if (req.url.startsWith("/kdp/jobs/weekly-research/")) {
      res.end(JSON.stringify({ status: "completed", result: {
        ok: false, status: "optimisation_blocked", technicalFailures: 0, listingUpdates: 0,
      } }));
      return;
    }
    if (req.url.startsWith("/kdp/jobs/audit-print-pricing/")) {
      res.end(JSON.stringify({ status: "completed", result: {
        ok: true, schemaVersion: 1, examined: 0, publishedPrintEditions: 0, kdpWritesPerformed: false,
        results: [{ title: "not-part-of-durable-scheduler-evidence" }],
      } }));
      return;
    }
    res.end(JSON.stringify({ status: "failed", result: {
      ok: false, status: "preflight_failed", failureStage: "signed_in_metadata_plan", kdpWritesPerformed: false,
      error: "not-part-of-durable-scheduler-evidence",
    } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = path.join(dir, "scheduler-state.json");
    const suffix = Date.now();
    const { runJob, resultSummary } = await import(`../src/scheduler.js?kdp-mutation=${suffix}`);
    const printRef = { bucket: "kdp", key: "print/production/reports/2026-12-02/2026-12-02T16-15-34-473Z.json" };
    assert.deepEqual(resultSummary({ group: "kdp", asyncJob: { result: { reportRef: printRef } } }).kdpOutcome, {
      reportRef: printRef,
    });
    assert.equal(resultSummary({ group: "kdp", asyncJob: { result: {
      reportRef: { bucket: "kdp", key: "print/production/reports/../../private" },
    } } }).kdpOutcome, null);
    const realJob = id => {
      const job = baseJobs.find(x => x.id === id);
      const url = `http://127.0.0.1:${server.address().port}${job.targetPath}`;
      return { ...job, url, targetUrl: url, authEnv: null, requiredServices: [] };
    };
    const first = realJob("kdp-uk-royalty-floor-1435");
    const second = realJob("kdp-uk-royalty-floor-1635");
    const morning = new Date("2026-12-02T14:35:00Z");
    const firstResult = await runJob(first, { at: morning, trigger: "test" });
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.asyncFailure.status, "failed");
    assert.equal(firstResult.asyncFailure.asyncId, "worker-session-1");

    // Verify the same slot remains consumed after reconstructing scheduler state.
    const { runJob: afterRestart } = await import(`../src/scheduler.js?kdp-mutation-restart=${suffix}`);
    const repeat = await afterRestart(first, { at: new Date("2026-12-02T14:46:00Z"), trigger: "test" });
    assert.equal(repeat.reason, "already-ran-for-this-schedule-window");
    assert.equal(posts.length, 1);

    const later = await afterRestart(second, { at: new Date("2026-12-02T16:35:00Z"), trigger: "test" });
    assert.equal(later.ok, false);
    assert.equal(later.asyncFailure.asyncId, "worker-session-2");

    // Exercise the existing worker contract as it will operate after the
    // separately verified Kindle acceptance hold is released.
    const print = { ...realJob("kdp-print-pricing-1710"), ownerHold: null };
    const noOp = await afterRestart(print, { at: new Date("2026-12-02T17:10:00Z"), trigger: "test" });
    assert.equal(noOp.ok, true, "the worker completed; that is not a verified price correction");
    assert.equal(posts.length, 3);

    const research = realJob("kdp-weekly-research");
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T12:00:00Z") });
    const blocked = await afterRestart(research, { at: new Date("2026-12-02T12:00:00Z"), trigger: "test" });
    assert.equal(blocked.ok, false);
    t.mock.timers.setTime(Date.parse("2026-12-02T12:30:00Z"));
    const repeated = await afterRestart(research, { at: new Date("2026-12-02T12:30:00Z"), trigger: "test" });
    assert.equal(repeated.reason, "already-ran-for-this-schedule-window");
    assert.equal(posts.length, 4);
    t.mock.timers.setTime(Date.parse("2026-12-03T12:00:00Z"));
    const next = await afterRestart(research, { at: new Date("2026-12-03T12:00:00Z"), trigger: "test" });
    assert.equal(next.ok, false);
    assert.equal(posts.length, 5);
    assert.deepEqual(resultSummary({ group: "kdp", asyncJob: { result: {
      ok: true, status: "quota_deferred", kdpWritesPerformed: false, quotaDeferred: 4, submitted: 0,
    } } }).kdpOutcome, { ok: true, status: "quota_deferred", kdpWritesPerformed: false, quotaDeferred: 4, submitted: 0, noWork: true });

    const stateText = await readFile(process.env.STATE_FILE, "utf8");
    const durable = JSON.parse(stateText).recentResults;
    assert.deepEqual(durable.find(x => x.job === first.id).kdpOutcome, {
      ok: false, kdpWritesPerformed: false, status: "preflight_failed", failureStage: "signed_in_metadata_plan",
    });
    assert.deepEqual(durable.find(x => x.job === print.id).kdpOutcome, {
      ok: true, kdpWritesPerformed: false, publishedPrintEditions: 0, examined: 0, noWork: true,
    });
    assert.doesNotMatch(stateText, /not-part-of-durable-scheduler-evidence/);
  } finally {
    if (saved.backend === undefined) delete process.env.MAST_STATE_BACKEND;
    else process.env.MAST_STATE_BACKEND = saved.backend;
    if (saved.file === undefined) delete process.env.STATE_FILE;
    else process.env.STATE_FILE = saved.file;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


test("owner Kindle acceptance hold consumes only routine print write slots without dispatch", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mast-kdp-print-hold-"));
  const saved = { backend: process.env.MAST_STATE_BACKEND, file: process.env.STATE_FILE };
  let requests = 0;
  const server = createServer((_req, res) => { requests++; res.end("{}"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.MAST_STATE_BACKEND = "local";
    process.env.STATE_FILE = path.join(dir, "scheduler-state.json");
    const { runJob } = await import(`../src/scheduler.js?kdp-print-hold=${Date.now()}`);
    const held = baseJobs.filter(job => job.ownerHold === "kdp-kindle-acceptance-hold");
    assert.deepEqual(held.map(job => job.id).sort(),
      ["kdp-print-pricing-1540", "kdp-print-pricing-1710", "kdp-print-production"]);
    for (const job of held) {
      const url = `http://127.0.0.1:${server.address().port}${job.targetPath}`;
      const at = new Date(`2026-12-17T${job.schedule.time}:00Z`);
      const target = { ...job, url, targetUrl: url, authEnv: null, requiredServices: [] };
      for (const force of [false, true]) {
        const result = await runJob(target, { at, trigger: "test", force });
        assert.equal(result.ok, null);
        assert.equal(result.skipped, true);
        assert.equal(result.reason, "kdp-kindle-acceptance-hold");
      }
    }
    assert.equal(requests, 0);
    const durable = JSON.parse(await readFile(process.env.STATE_FILE, "utf8"));
    for (const job of held) {
      assert.ok(durable.lastRunKeys[job.id]);
      const rows = durable.recentResults.filter(row => row.job === job.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].reason, "kdp-kindle-acceptance-hold");
      assert.equal(rows[0].ok, null);
    }
    assert.equal(durable.metrics.jobsSucceeded, 0);
  } finally {
    if (saved.backend === undefined) delete process.env.MAST_STATE_BACKEND;
    else process.env.MAST_STATE_BACKEND = saved.backend;
    if (saved.file === undefined) delete process.env.STATE_FILE;
    else process.env.STATE_FILE = saved.file;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
