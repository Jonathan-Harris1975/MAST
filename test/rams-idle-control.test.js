import test from "node:test";
import assert from "node:assert/strict";
import { jobs } from "../src/jobs.js";
import { isTimedJobDue } from "../src/scheduler.js";
import { reconcileStaleIdleBoot, idleAdmission, idleScheduleHold, jobUsesRams, completedActivityEntry, IDLE_COOLDOWN_MS } from "../src/rams-idle-control.js";
import { createPowerLedger } from "../src/rams-power-ledger.js";
import { advanceRamsPower } from "../src/rams-power-control.js";

const at = new Date("2026-12-29T10:00:00.000Z");
const now = at.getTime();
const old = new Date(now - IDLE_COOLDOWN_MS - 60_000).toISOString();
const boot = "a".repeat(32);
const transition = "b".repeat(32);
const state = { services: { rams: { state: "online" } }, recentResults: [] };
const gate = { schemaVersion: 1, idleTransitionCAS: 1, state: "idle", bootId: boot, currentBootId: boot, transitionId: transition, recordedAt: old, dependenciesReady: true };
const observation = { intent: null, activities: [], writtenAt: old };
const lifecycle = { state: "online", since: old, lastActionAt: old };
const wake = { version: 1, service: "rams", requestId: "c".repeat(32), requestedAt: old };
const input = overrides => ({ gate, observation, lifecycle, wake, now, ...overrides });

test("exact old idle gate, durable activity time, lifecycle and wake permit only a new guarded idle attempt", () => {
  assert.equal(idleAdmission(input()).allowed, true);
  for (const recent of [new Date(now - 1000).toISOString(), new Date(now - IDLE_COOLDOWN_MS + 1).toISOString()]) {
    assert.equal(idleAdmission(input({ wake: { ...wake, requestedAt: recent } })).reason, "idle-cooldown");
    assert.equal(idleAdmission(input({ gate: { ...gate, recordedAt: recent } })).allowed, false);
    assert.equal(idleAdmission(input({ observation: { ...observation, writtenAt: recent } })).allowed, false);
    assert.equal(idleAdmission(input({ lifecycle: { ...lifecycle, lastActionAt: recent } })).allowed, false);
  }
  for (const bad of [{ ...gate, state: "work" }, { ...gate, state: "drain" }, { ...gate, bootId: transition },
    { ...gate, transitionId: "" }, { ...gate, idleTransitionCAS: undefined }, { ...gate, dependenciesReady: false }, { ...gate, recordedAt: null }]) {
    assert.equal(idleAdmission(input({ gate: bad })).allowed, false);
  }
  assert.equal(idleAdmission(input({ observation: { ...observation, intent: { phase: "fencing" } } })).allowed, false);
  assert.equal(idleAdmission(input({ observation: { ...observation, activities: [{ jobId: "audit" }] } })).allowed, false);
  assert.equal(idleAdmission(input({ observation: { ...observation, activities: null } })).allowed, false);
  assert.equal(idleAdmission(input({ lifecycle: { ...lifecycle, state: "starting" } })).allowed, false);
  assert.equal(idleAdmission(input({ wake: { ...wake, requestedAt: "invalid" } })).allowed, false);
  assert.equal(idleAdmission(input({ wake: { ...wake, requestedAt: new Date(now + 6000).toISOString() } })).allowed, false);
});

test("actual catalogue covers monthly audits, implicit HIVE Council dependency, wake schedules and manual routes", () => {
  assert.ok(jobs.every(job => jobUsesRams(job, jobs) !== null));
  const relevant = jobs.filter(job => jobUsesRams(job, jobs)).map(job => job.id);
  for (const id of ["website-audit-pipeline", "hive-monthly-governance-review", "rams-rebuild-on-brand",
    "rams-power-resume-website-audit", "pretrigger-website-audit-pipeline-health"]) assert.ok(relevant.includes(id));
  assert.ok(!relevant.includes("rams-power-pause-after-website-audit"));
  const check = args => idleScheduleHold({ catalogue: jobs, activeJobIds: [], state, at,
    isDue: isTimedJobDue, ...args });
  assert.equal(check({}), null);
  assert.equal(check({ activeJobIds: ["hive-monthly-governance-review"] }), "idle-active-or-unknown-job");
  assert.equal(check({ activeJobIds: ["unrecognised-active-job"] }), "idle-active-or-unknown-job");
  assert.equal(check({ at: new Date("2027-01-01T06:00:00Z") }), "idle-scheduled-work-protected");
  assert.equal(check({ at: new Date("2027-01-01T18:00:00Z") }), "idle-scheduled-work-protected");
  assert.equal(check({ catalogue: [{ id: "unknown", requiredServices: ["rams"], schedule: { type: "custom" } }] }), "idle-schedule-unverified");
  const pending = { job: "website-audit-pipeline", runKey: "exact-attempt", ok: null, pending: true };
  assert.equal(check({ state: { ...state, recentResults: [pending] } }), "idle-uncertain-work");
  assert.equal(check({ state: { ...state, recentResults: [{ ...pending, ok: true, pending: false }, pending] } }), null);
});

function ledgerFixture() {
  let saved = { etag: "old", value: { version: 1, intent: null, writtenAt: old } }, generation = 0;
  const io = { read: async () => structuredClone(saved), legacyIntent: () => null,
    write: async (value, condition) => {
      if (condition.IfMatch !== saved.etag) throw new Error("412");
      saved = { etag: String(++generation), value: structuredClone(value) };
      return { ETag: saved.etag };
    } };
  return { io, get saved() { return saved; } };
}

test("activity baseline, exclusive CAS, exact terminal receipt and competing power intent survive restart", async () => {
  const f = ledgerFixture();
  const a = createPowerLedger(f.io), b = createPowerLedger(f.io);
  await a.readIntent();
  await b.readIntent();
  assert.equal(a.observation().activities, null);
  assert.equal(await a.baselineActivities(), true);
  await assert.rejects(b.persist({ phase: "fencing", token: transition, bootId: boot }), /412/);
  await b.readIntent();
  const entry = await b.reserveActivity("website-audit-pipeline", "website-audit-pipeline:Europe/London:2027-01-01:20:00");
  await a.readIntent();
  assert.deepEqual(a.observation().activities, [entry]);
  assert.equal((await a.reserveActivity(entry.jobId, entry.runKey)).startedAt, entry.startedAt);
  const record = { job: entry.jobId, runKey: entry.runKey, ok: true, finishedAt: entry.startedAt, status: 202 };
  assert.equal(completedActivityEntry([entry], { recentResults: [record] }), null);
  assert.equal(completedActivityEntry([entry], { recentResults: [{ ...record, ramsIdleActivityTerminal: true,
    ramsIdleActivityStartedAt: "other" }] }), null);
  assert.deepEqual(completedActivityEntry([entry], { recentResults: [{ ...record, ramsIdleActivityTerminal: true,
    ramsIdleActivityStartedAt: entry.startedAt }] }), entry);
  const intent = { phase: "fencing", token: transition, bootId: boot };
  await a.persist(intent);
  await assert.rejects(b.settleActivity(entry), /412/);
  await b.readIntent();
  assert.equal(await b.settleActivity(entry), true);
  assert.deepEqual(f.saved.value.intent, intent);
  assert.deepEqual(f.saved.value.activities, []);
});

function powerFixture() {
  let intent = null, current = { ...gate }, status = "HEALTHY";
  const sends = [], changes = [];
  const io = {
    provider: async () => ({ status }), gate: async () => ({ ...current }), ready: async () => true,
    persist: async value => { intent = value; },
    change: async (action, token, id, expectedTransitionId) => {
      changes.push(action);
      if (action === "acquire") {
        current = { ...gate, state: "drain", token, currentBootId: id };
        return { safe: true, token, currentBootId: id, expectedTransitionId };
      }
      current = { ...gate, state: "idle" };
      return { released: true, currentBootId: id };
    },
    send: async action => { sends.push(action); },
    beforeFence: async currentGate => idleAdmission(input({ gate: currentGate })).allowed,
    beforeAcquire: async () => true, beforeSend: async () => true,
  };
  return { io, sends, changes, get intent() { return intent; }, set status(value) { status = value; } };
}

test("idle policy actually uses existing sole guarded power path, one pause only", async () => {
  const f = powerFixture();
  assert.equal((await advanceRamsPower("pause", f.intent, f.io)).reason, "pause-awaiting-provider");
  assert.deepEqual(f.sends, ["pause"]);
  assert.equal(f.intent.phase, "pause_sent");
  assert.equal((await advanceRamsPower("pause", f.intent, f.io)).reason, "pause-outcome-unverified");
  assert.deepEqual(f.sends, ["pause"]);
  f.status = "PAUSED";
  assert.equal((await advanceRamsPower("pause", f.intent, f.io)).state, "standby");
});

test("fresh wake racing before gate acquire or provider send cancels only this known new fence", async () => {
  for (const hook of ["beforeFence", "beforeAcquire", "beforeSend"]) {
    const f = powerFixture();
    f.io[hook] = async () => false;
    const result = await advanceRamsPower("pause", f.intent, f.io);
    assert.match(result.reason, /^idle-/);
    assert.deepEqual(f.sends, []);
    assert.equal(f.intent, null);
    assert.deepEqual(f.changes, hook === "beforeSend" ? ["acquire", "release"] : []);
  }
});

test("drain failure or failed cancellation never sends an unverified provider mutation", async () => {
  const f = powerFixture();
  f.io.change = async () => ({ safe: false });
  assert.equal((await advanceRamsPower("pause", f.intent, f.io)).reason, "durable-idle-not-certified");
  assert.equal(f.intent.phase, "fencing"); assert.deepEqual(f.sends, []);
  const g = powerFixture();
  g.io.beforeSend = async () => false;
  const change = g.io.change;
  g.io.change = async (action, ...args) => action === "release" ? { released: false } : change(action, ...args);
  assert.equal((await advanceRamsPower("pause", g.intent, g.io)).reason, "idle-fence-release-unverified");
  assert.equal(g.intent.phase, "fencing"); assert.deepEqual(g.sends, []);
});

test("after uncertain provider submission, new idle hooks cannot clear/replay existing exact power intent", async () => {
  const f = powerFixture();
  f.io.send = async action => { f.sends.push(action); throw new Error("lost response"); };
  await assert.rejects(advanceRamsPower("pause", f.intent, f.io), /lost response/);
  f.io.beforeSend = async () => false;
  assert.equal((await advanceRamsPower("pause", f.intent, f.io)).reason, "pause-outcome-unverified");
  assert.deepEqual(f.sends, ["pause"]);
});

test("older RAMS or missing exact expected-transition proof cannot send provider pause", async () => {
  const old = powerFixture();
  old.io.gate = async () => ({ ...gate, idleTransitionCAS: undefined });
  assert.equal((await advanceRamsPower("pause", old.intent, old.io)).reason, "idle-transition-cas-unverified");
  assert.equal(old.intent, null); assert.deepEqual(old.sends, []);
  const mismatch = powerFixture();
  mismatch.io.change = async () => ({ safe: false, reason: "idle-transition-changed", currentBootId: boot, expectedTransitionId: transition });
  assert.equal((await advanceRamsPower("pause", mismatch.intent, mismatch.io)).reason, "idle-transition-changed");
  assert.equal(mismatch.intent, null); assert.deepEqual(mismatch.sends, []);
  const unverified = powerFixture();
  unverified.io.change = async (action, token, currentBootId) => ({ safe: true, token, currentBootId });
  assert.equal((await advanceRamsPower("pause", unverified.intent, unverified.io)).reason, "durable-idle-not-certified");
  assert.equal(unverified.intent.phase, "fencing"); assert.deepEqual(unverified.sends, []);
  assert.equal(unverified.intent.idleExpectedTransitionId, transition);
});

test("stale boot reconciliation is exact, does not call provider, and restarts cooldown", async () => {
  const stale = { ...gate, bootId: "d".repeat(32), idleBootReconcileCAS: 1 };
  let current = structuredClone(stale), changes = 0;
  const io = { gate: async () => structuredClone(current), clear: async () => true,
    change: async (action, token, bootId, expectedTransitionId) => {
      changes++;
      assert.equal(action, "reconcile-idle");
      assert.match(token, /^[a-f0-9]{32}$/);
      assert.equal(bootId, stale.currentBootId);
      assert.equal(expectedTransitionId, stale.transitionId);
      current = { ...gate, idleBootReconcileCAS: 1, transitionId: "e".repeat(32), recordedAt: at.toISOString() };
      return { reconciled: true, currentBootId: bootId, expectedTransitionId, transitionId: current.transitionId, recordedAt: current.recordedAt };
    } };
  assert.equal(await reconcileStaleIdleBoot(input({ gate: stale, io })), true);
  assert.equal(changes, 1);
  assert.equal(idleAdmission(input({ gate: current })).reason, "idle-cooldown");
  assert.equal(await reconcileStaleIdleBoot(input({ gate: stale, io })), false);
  assert.equal(changes, 1);
  for (const override of [
    { scheduleHold: "unknown" }, { observation: { ...observation, activities: [{ jobId: "audit" }] } },
    { observation: { ...observation, intent: { phase: "fencing" } } },
    { wake: { ...wake, requestedAt: at.toISOString() } },
    { gate: { ...stale, state: "drain" } }, { gate: { ...stale, idleBootReconcileCAS: undefined } },
    { io: { ...io, clear: async () => false } },
  ]) {
    current = stale;
    assert.equal(await reconcileStaleIdleBoot(input({ gate: stale, io, ...override })), false);
    assert.equal(changes, 1);
  }
  current = stale;
  const failed = { ...io, change: async () => { throw new Error("unknown"); } };
  await assert.rejects(reconcileStaleIdleBoot(input({ gate: stale, io: failed })), /unknown/);
  assert.equal(changes, 1);
});

test("reconciliation-only flag defaults off and its no-work tick cannot submit provider actions", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/scheduler.js", import.meta.url), "utf8");
  const env = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  assert.match(env, /^RAMS_IDLE_PAUSE_ENABLED=false$/m);
  assert.match(env, /^RAMS_IDLE_BOOT_RECONCILE_ENABLED=false$/m);
  const branch = source.split("function ramsIdleBootReconcileEnabled()")[1].split("let lastIdleCheckAt")[0];
  assert.ok(branch.includes('process.env.RAMS_IDLE_BOOT_RECONCILE_ENABLED === "true"'));
  assert.ok(!branch.includes("ramsIdlePauseEnabled"));
  assert.match(branch, /await io.assertOwner\(\)/);
  assert.match(branch, /await io.provider\(\)\)\.status !== "HEALTHY"/);
  assert.doesNotMatch(branch, /advanceRamsPower|io\.send\(|io\.persist\(/);
  assert.match(source, /if \(!await maybeReconcileRamsBoot\(\)\) await maybePauseIdleRams\(\)/);
});
