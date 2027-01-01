import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseJobs } from "../src/jobs.js";

export const job = baseJobs.find(j => j.id === "comms-hub-monthly-housekeeping");
const stages = job.responsePolicy.checks.find(c => c.type === "arrayKeySetEquals").values.map(name => ({ name, ok: true }));
export async function fixture(t, mode) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mast-housekeeping-receipt-"));
  const env = { MAST_STATE_BACKEND: "local", STATE_FILE: path.join(dir, "state.json"), AIMS_API_KEY: "synthetic-only", REQUEST_TIMEOUT_MS: "250" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const requests = [];
  let saved;
  let reads = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    assert.equal(req.headers.authorization, "Bearer synthetic-only");
    if (req.method === "POST") {
      const now = new Date();
      const date = new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "2-digit", timeZone: "Europe/London" }).formatToParts(now);
      const part = type => date.find(p => p.type === type).value;
      saved = { id: "hkr_synthetic", window_key: "monthly:" + part("year") + "-" + part("month"), run_type: "monthly", status: "complete", dry_run: false, started_at: now.toISOString(), completed_at: now.toISOString(), stages };
      if (mode === "stale") saved.started_at = new Date(now.getTime() - 86400000).toISOString();
      if (mode === "dry") saved.dry_run = true;
      if (mode === "partial") saved.status = "partial";
      if (mode === "missing") saved.stages = stages.slice(1);
      if (["bad-stage", "delayed-bad-stage"].includes(mode)) saved.stages = [{...stages[0], ok: false}, ...stages.slice(1)];
      if (mode === "wrong-month") saved.window_key = "monthly:2000-01";
      if (mode === "future") saved.completed_at = new Date(now.getTime() + 86400000).toISOString();
      if (mode === "normal") {res.writeHead(200);res.end(JSON.stringify({ok:true, permanent:true, runType:"monthly", stages}));return;}
      if (mode === "stalled-headers") return;
      if (mode === "stalled-body") {res.writeHead(200);res.write("{");return;}
      if (mode === "explicit-failure") {res.writeHead(200);res.end(JSON.stringify({ok: false}));return;}
      // AIMS persisted the result but MAST's response has been lost.
      res.destroy();
    } else {
      assert.equal(req.url, "/comms-hub/maintenance/status");
      reads += 1;
      if (mode === "denied") {res.writeHead(403);res.end();return;}
      res.writeHead(200, { "content-type": "application/json" });
      const pending = mode === "running-then-complete" && reads === 1
        || ["delayed-complete", "delayed-bad-stage"].includes(mode) && reads <= 3;
      const run = pending ? {...saved, status:"running"} : saved;
      res.end(JSON.stringify({ok: true, service: "comms-hub", status:{enabled:true, retentionPolicyHealthy:true, runs:[run]}}));
    }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir,{recursive:true,force:true});
  });
  const {runJob, resultSummary} = await import("../src/scheduler.js?monthly-receipt=" + mode);
  const url = "http://127.0.0.1:" + server.address().port + job.targetPath;
  const result = await runJob({...job, url, targetUrl:url, requiredServices:[]}, {at:new Date(), trigger:"test"});
  return {result, requests, summary:resultSummary(result), state:JSON.parse(await readFile(env.STATE_FILE,"utf8"))};
}
