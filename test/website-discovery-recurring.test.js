import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const flagPrefix = "MAST_WEBSITE_DISCOVERY_";
const flags = ["SEO", "SERPAPI", "OPENPAGERANK", "GOOGLE_INDEX_INSPECTION", "CLOUDFLARE_CRAWLER", "CLOUDFLARE_SELF_IDENTIFIED", "CLORO", "CRAWLGRAPH"]
  .map(name => flagPrefix + name + "_RECURRING_ENABLED");
for (const flag of flags) process.env[flag] = "true";
process.env.APP_ENV = "test";
process.env.NODE_ENV = "test";
process.env.MAST_STATE_BACKEND = "local";
process.env.AIMS_BASE_URL = "https://aims.example";
delete process.env.OPS_ALERT_WEBHOOK_URL;
delete process.env.OPS_ALERT_WEBHOOK_TOKEN;
const { baseJobs, pretriggerJobs } = await import("../src/jobs.js");
const { validateJobRegistry } = await import("../src/schedule-validation.js");
const job = baseJobs.find(candidate => candidate.id === "website-discovery-recurring-seo-metrics-api");
const slot = new Date("2026-07-07T20:18:00Z");
const receipt = { ok: true, provider: "seo-metrics-api", slotDate: "2026-07-07", status: "retained" };
const schedulerToken = "a".repeat(32);
const suiteBearer = "synthetic-suite-test-token";
let serial = 0;

async function isolated(t, at = slot) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mast-web-discovery-test-"));
  const stateFile = path.join(directory, "state.json");
  process.env.STATE_FILE = stateFile;
  process.env.AIMS_API_KEY = suiteBearer;
  process.env.MAST_WEBSITE_DISCOVERY_SCHEDULER_TOKEN = schedulerToken;
  t.mock.timers.enable({ apis: ["Date"], now: at });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const load = () => import(`../src/scheduler.js?website-discovery=${++serial}`);
  return { scheduler: await load(), load, stateFile };
}

test("all eight supported lanes are independently opt-in and never create pretriggers", () => {
  const childEnv = { ...process.env, ...Object.fromEntries(flags.map(flag => [flag, "false"])) };
  const script = 'import { jobs } from "./src/jobs.js"; console.log(jobs.filter(j=>j.websiteDiscoveryRecurring).map(j=>j.id).join(","));';
  const spawn = (env) => spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
  const disabled = spawn(childEnv);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stdout.trim(), "");
  const cloroOnly = spawn({ ...childEnv, [flagPrefix + "CLORO_RECURRING_ENABLED"]: "true" });
  assert.equal(cloroOnly.status, 0, cloroOnly.stderr);
  assert.equal(cloroOnly.stdout.trim(), "website-discovery-recurring-cloro");
  const crawlOnly = spawn({ ...childEnv, [flagPrefix + "CRAWLGRAPH_RECURRING_ENABLED"]: "true" });
  assert.equal(crawlOnly.status, 0, crawlOnly.stderr);
  assert.equal(crawlOnly.stdout.trim(), "website-discovery-recurring-crawlgraph");
  assert.deepEqual(validateJobRegistry(baseJobs), []);
  const lanes = baseJobs.filter(candidate => candidate.websiteDiscoveryRecurring);
  assert.equal(lanes.length, 8);
  assert.deepEqual(lanes.find(lane => lane.body.provider === "crawlgraph").schedule,
    { type: "weekly", days: ["friday"], time: "09:40", timezone: "UTC", catchUpMinutes: 30 });
  for (const lane of lanes) {
    assert.equal(lane.schedule.timezone, "UTC");
    assert.equal(lane.schedule.catchUpMinutes, 30);
    assert.equal(lane.body.provider, lane.id.replace("website-discovery-recurring-", ""));
    assert.equal(lane.requestRetries, 0);
    assert.equal(lane.consumeFailureWindow, true);
    assert.ok(!pretriggerJobs.some(pretrigger => pretrigger.sourceJobId === lane.id));
  }
});

test("W03 sends only the owned-evidence lane ID and UTC date, with no replay after a lost result", async t => {
  const graphSlot = new Date("2027-01-08T09:41:00Z");
  const graph = baseJobs.find(candidate => candidate.id === "website-discovery-recurring-crawlgraph");
  const { scheduler, load } = await isolated(t, graphSlot);
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://aims.example/ops/website-discovery/provider-recurring");
    assert.equal(options.headers.authorization, "Bearer " + suiteBearer);
    assert.equal(options.headers["x-aims-website-scheduler-token"], schedulerToken);
    assert.deepEqual(JSON.parse(options.body), { provider: "crawlgraph", slotDate: "2027-01-08" });
    throw new Error("lost AIMS response fixture");
  });
  assert.equal((await scheduler.runJob(graph, { at: graphSlot, trigger: "scheduled-tick" })).ok, false);
  const restarted = await load();
  assert.equal((await restarted.runJob(graph, { at: graphSlot })).reason, "already-ran-for-this-schedule-window");
  assert.equal(fetch.mock.callCount(), 1);
});

test("scheduled dispatch persists one-shot intent before an exact dual-auth no-redirect POST", async t => {
  const { scheduler, stateFile } = await isolated(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://aims.example/ops/website-discovery/provider-recurring");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer " + suiteBearer);
    assert.equal(options.headers["x-aims-website-scheduler-token"], schedulerToken);
    const runKey = scheduler.buildRunKey(job, slot);
    assert.equal(runKey, "website-discovery-recurring-seo-metrics-api:UTC:2026-07-07:20:15");
    assert.equal(options.headers["x-idempotency-key"], runKey);
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).lastRunKeys[job.id], runKey);
    assert.deepEqual(JSON.parse(options.body), { provider: receipt.provider, slotDate: receipt.slotDate });
    return Response.json(receipt);
  });

  const result = await scheduler.runJob(job, { at: slot, trigger: "scheduled-tick" });
  assert.equal(result.ok, true);
  assert.equal(result.responsePolicy.observations[0].status, "retained");
  const replay = await scheduler.runJob(job, { at: slot });
  assert.equal(replay.reason, "already-ran-for-this-schedule-window");
  assert.equal(fetch.mock.callCount(), 1);
});

for (const status of ["no_work", "duplicate"]) {
  test(`AIMS ${status} settles the slot without claiming fresh evidence`, async t => {
    const { scheduler } = await isolated(t);
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...receipt, status }));
    const result = await scheduler.runJob(job, { at: slot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.responsePolicy.observations, [{
      type: "websiteDiscoveryRecurring", provider: receipt.provider, slotDate: receipt.slotDate, status,
    }]);
    assert.equal((await scheduler.runJob(job, { at: slot })).reason, "already-ran-for-this-schedule-window");
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("manual trigger, non-UTC-day replay, expired window and runtime opt-out are not dispatched", async t => {
  const { scheduler } = await isolated(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected fetch"));
  assert.equal((await scheduler.runJob(job, { at: slot, trigger: "manual-run", force: true })).reason, "scheduled-only");
  assert.equal((await scheduler.runJob(job, { at: new Date("2026-06-30T20:18:00Z") })).reason, "outside-website-discovery-slot");
  t.mock.timers.setTime(new Date("2026-07-07T20:45:00Z").getTime());
  assert.equal((await scheduler.runJob(job, { at: slot })).reason, "outside-website-discovery-slot");
  process.env[flags[0]] = "false";
  try {
    assert.equal((await scheduler.runJob(job, { at: slot })).reason, "website-discovery-recurring-disabled");
  } finally {
    process.env[flags[0]] = "true";
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("placeholder scheduler credentials consume the offered slot without making a request", async t => {
  const { scheduler } = await isolated(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected fetch"));
  process.env.MAST_WEBSITE_DISCOVERY_SCHEDULER_TOKEN = "{{secret.website_scheduler_not_set}}";
  const result = await scheduler.runJob(job, { at: slot });
  assert.equal(result.ok, false);
  assert.equal((await scheduler.runJob(job, { at: slot })).reason, "already-ran-for-this-schedule-window");
  assert.equal(fetch.mock.callCount(), 0);
});

for (const [name, respond] of [
  ["HTTP 503", () => new Response("private provider diagnostic", { status: 503 })],
  ["misbound receipt", () => Response.json({ ...receipt, slotDate: "2026-07-06", diagnostic: "private provider diagnostic" })],
  ["non-200 success", () => Response.json(receipt, { status: 202 })],
  ["oversized receipt", () => new Response("private provider diagnostic".repeat(300))],
  ["uncertain transport", () => { throw new Error("private provider diagnostic"); }],
]) {
  test(`${name} is not replayed after a scheduler restart`, async t => {
    const { scheduler, load, stateFile } = await isolated(t);
    const fetch = t.mock.method(globalThis, "fetch", async () => respond());
    assert.equal((await scheduler.runJob(job, { at: slot })).ok, false);
    const restarted = await load();
    assert.equal((await restarted.runJob(job, { at: slot })).reason, "already-ran-for-this-schedule-window");
    const saved = await readFile(stateFile, "utf8");
    assert.ok(!saved.includes("private provider diagnostic"));
    assert.ok(!saved.includes(suiteBearer));
    assert.ok(!saved.includes(schedulerToken));
    assert.equal(fetch.mock.callCount(), 1);
  });
}
