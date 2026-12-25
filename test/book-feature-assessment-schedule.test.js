import test from "node:test";
import assert from "node:assert/strict";
import { evaluateResponsePolicy } from "../src/response-policy.js";

test("Book Feature assessment is registered separately and inactive until its deployment switch is enabled", async () => {
  const previous = process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED;
  process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED = "false";
  const { baseJobs } = await import(`../src/jobs.js?book-feature-default-${Date.now()}`);
  if (previous === undefined) delete process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED;
  else process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED = previous;
  const job = baseJobs.find((item) => item.id === "book-feature-outreach-assessment");
  assert.ok(job);
  assert.equal(job.group, "book-feature-outreach");
  assert.equal(job.targetPath, "/outreach/book-feature/run");
  assert.equal(job.schedule.type, "manual");
  assert.equal(job.asyncStatus.statusPath, "/outreach/book-feature/jobs/run/{id}");
  assert.equal(job.asyncStatus.terminalResponsePolicy.checks[1].path, "result.dispatched");
  assert.equal(job.asyncStatus.terminalResponsePolicy.checks[1].value, 0);
  assert.equal(job.asyncStatus.terminalResponsePolicy.checks[2].path, "result.queued");
  assert.equal(job.asyncStatus.terminalResponsePolicy.checks[2].value, 0);
});

test("enabled Book Feature uses the Europe/London Tuesday and Thursday 09:00 clock", async () => {
  const previous = process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED;
  process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED = "true";
  try {
    const { baseJobs: enabledJobs } = await import(`../src/jobs.js?book-feature-schedule-${Date.now()}`);
    const job = enabledJobs.find((item) => item.id === "book-feature-outreach-assessment");
    assert.deepEqual(job.schedule, { type: "weekly", days: ["tuesday", "thursday"],
      time: "09:00", timezone: "Europe/London", catchUpMinutes: 120 });
  } finally {
    if (previous === undefined) delete process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED;
    else process.env.MAST_BOOK_FEATURE_ASSESSMENT_ENABLED = previous;
  }
});

test("ordinary and single-inbox Book Feature enforce independent terminal receipt limits", async () => {
  const { baseJobs } = await import("../src/jobs.js");
  const ordinary = baseJobs.find(job => job.id === "book-feature-outreach-assessment");
  const controlled = baseJobs.find(job => job.id === "book-feature-controlled-acceptance");
  assert.equal(controlled.targetPath, "/outreach/book-feature/controlled-assessment");
  assert.equal(controlled.asyncStatus.statusPath, ordinary.asyncStatus.statusPath);
  const passes = (job, result) => evaluateResponsePolicy(
    job.asyncStatus.terminalResponsePolicy, JSON.stringify({ status: "completed", result })
  ).ok;
  const zero = { ok: true, queued: 0, dispatched: 0 };
  const one = { ok: true, queued: 1, dispatched: 0 };
  for (const job of [ordinary, controlled]) {
    assert.equal(passes(job, zero), true);
    assert.equal(passes(job, { ...zero, skipped: true, reason: "not_authorised" }), true);
    for (const queued of [undefined, null, "0", "1", false, true, -1, 0.5, 2]) {
      assert.equal(passes(job, { ...zero, queued }), false, `queued=${queued}`);
    }
    for (const dispatched of [undefined, null, "0", false, -1, 1]) {
      assert.equal(passes(job, { ...zero, dispatched }), false, `dispatched=${dispatched}`);
      assert.equal(passes(job, { ...one, dispatched }), false, `dispatched=${dispatched}`);
    }
    for (const ok of [undefined, false, "true", 1]) {
      assert.equal(passes(job, { ...zero, ok }), false);
      assert.equal(passes(job, { ...one, ok }), false);
    }
  }
  assert.equal(passes(ordinary, one), false);
  assert.equal(passes(controlled, one), true);
});
