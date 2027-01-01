import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { verifyOwnDeploymentHeartbeat } from "../src/mast-deployment-heartbeat.js";

const SHA = "a".repeat(40);
const NOW = Date.parse("2027-01-01T12:00:00Z");
function snapshot(now = NOW) {
  return { version: 2, revision: SHA, lastTickAt: new Date(now - 6_000).toISOString(),
    metrics: { ticks: 42 }, operator: { schedulerEnabled: true, maintenanceMode: false },
    services: { hive: {state:"online", lastError:null}, rams: {state:"standby",lastError:null} } };
}
test("exact own durable deployment heartbeat is valid while RAMS/HIVE can be intentionally paused", () => {
  const row = snapshot();
  const r = verifyOwnDeploymentHeartbeat(row, SHA, SHA, NOW);
  assert.equal(r.revision, SHA);
  assert.equal(r.source, "durable-r2");
  assert.equal(r.heartbeatAgeSeconds, 6);
  assert.equal(r.ecosystemSmokeEligibility, "deferred-standby");
  assert.deepEqual(r.downstream,{hive:"ready",rams:"standby"});
  row.services.rams.state="online";
  assert.equal(verifyOwnDeploymentHeartbeat(row,SHA,SHA,NOW).ecosystemSmokeEligibility,"ready");
  row.services.hive.lastError="unknown";
  assert.equal(verifyOwnDeploymentHeartbeat(row,SHA,SHA,NOW).ecosystemSmokeEligibility,"unverified");
});
test("known persisted v1 ledger remains valid without migration, while unknown versions fail closed", () => {
  const old = {...snapshot(),version:1,startedAt:new Date(NOW-86_400_000).toISOString(),
    lastRunKeys:{"comms-hub-monthly-housekeeping":"comms-hub-monthly-housekeeping:Europe/London:2027-01-01:04:00"},
    intervalLastRunAt:{},recentResults:[],failureStreaks:{},reviewQueue:[],completedMonthlyAudits:{},
    monthlyAuditNotices:{},opsEventCustody:[],ramsPowerIntent:null};
  old.services = { aims:{state:"online",lastError:null},rams:{state:"online",lastError:null},
    hive:{state:"standby",lastError:null} };
  const original = JSON.stringify(old);
  const r=verifyOwnDeploymentHeartbeat(old,SHA,SHA,NOW);
  assert.equal(r.ecosystemSmokeEligibility,"deferred-standby");
  assert.deepEqual(r.downstream,{hive:"standby",rams:"ready"});
  assert.equal(JSON.stringify(old),original);
  for (const version of [undefined, null, 0, 3, "1", "2", true, {}])
    assert.throws(()=>verifyOwnDeploymentHeartbeat({...old,version},SHA,SHA,NOW),/durable-revision/);
  assert.throws(()=>verifyOwnDeploymentHeartbeat({...old,revision:"b".repeat(40)},SHA,SHA,NOW),/durable-revision/);
  assert.throws(()=>verifyOwnDeploymentHeartbeat({...old,lastTickAt:new Date(NOW-91_000).toISOString()},SHA,SHA,NOW),/durable-heartbeat/);
  assert.throws(()=>verifyOwnDeploymentHeartbeat({...old,operator:{schedulerEnabled:true,maintenanceMode:true}},SHA,SHA,NOW),/scheduler-not-operational/);
});
test("wrong native/ledger SHA, stale/future heartbeat, absent tick or disabled scheduler cannot certify own deployment", () => {
  for (const [row, deployed, reason] of [
    [snapshot(), "b".repeat(40), /runtime-revision/],
    [{...snapshot(),revision:"b".repeat(40)}, SHA, /durable-revision/],
    [{...snapshot(),revision:17}, SHA, /durable-revision/],
    [{...snapshot(),lastTickAt:new Date(NOW-91_000).toISOString()}, SHA,/durable-heartbeat/],
    [{...snapshot(),lastTickAt:new Date(NOW+6_000).toISOString()}, SHA,/durable-heartbeat/],
    [{...snapshot(),metrics:{ticks:0}}, SHA,/durable-heartbeat/],
    [{...snapshot(),operator:{schedulerEnabled:false,maintenanceMode:false}}, SHA,/scheduler-not-operational/],
    [{...snapshot(),operator:{schedulerEnabled:true,maintenanceMode:true}}, SHA,/scheduler-not-operational/],
  ]) assert.throws(()=>verifyOwnDeploymentHeartbeat(row,SHA,deployed,NOW),reason);
});

test("real worker heartbeat path GETs only canonical durable state through SAGE and never probes or wakes downstream", () => {
  const env = {
    PATH: process.env.PATH, KOYEB_GIT_SHA: SHA, APP_ENV:"production",
    RAMS_PRIVATE_MESH:"true", RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",
    AIMS_PRIVATE_MESH:"true", AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",
    MAST_SAGE_RUNTIME_ENABLED:"true", MAST_SAGE_STATE_ENABLED:"true",
    MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online", MAST_SAGE_RUNTIME_TOKEN:"a".repeat(43),
    MAST_STATE_BACKEND:"r2", R2_BUCKET_META_SYSTEM:"metasystem"
  };
  // The live scheduler retains the known v1 ledger schema across hydration.
  const row = {...snapshot(Date.now()),version:1};
  const code = `
    import assert from 'node:assert/strict';
    let calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push([String(url),options.method,options.body]);
      assert.equal(String(url),'https://sage.jonathan-harris.online/v1/egress/mast/runtime/state/scheduler');
      assert.equal(options.method,'GET');
      assert.equal(options.body,undefined);
      return new Response(JSON.stringify(${JSON.stringify(row)}),{headers:{
        'x-sage-state-result':'read',etag:'"'+'a'.repeat(32)+'"'
      }});
    };
    const {readOwnDeploymentHeartbeat}=await import('./src/scheduler.js');
    const result=await readOwnDeploymentHeartbeat('${SHA}');
    assert.equal(result.ecosystemSmokeEligibility,'deferred-standby');
    assert.equal(calls.length,1);
    await assert.rejects(readOwnDeploymentHeartbeat('b'.repeat(40)),/runtime-revision/);
    assert.equal(calls.length,1);
  `;
  const result=spawnSync(process.execPath,["--input-type=module","-e",code],{
    cwd:new URL("..",import.meta.url),env,encoding:"utf8",timeout:10_000});
  assert.equal(result.status,0,result.stderr+result.stdout);
});

test("actual workflow attestation rejects missing, duplicate, stale or inconsistent receipts", async t => {
  const workflow=await readFile(new URL("../.github/workflows/koyeb-deployment-watch.yml",import.meta.url),"utf8");
  const match=workflow.match(/python3 - <<'PYTHON'\n([\s\S]*?)\n          PYTHON/);
  assert.ok(match);
  const python=match[1].split("\n").map(l=>l.slice(10)).join("\n");
  const cwd=await mkdtemp(path.join(os.tmpdir(),"mast-own-heartbeat-"));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const output=path.join(cwd,"outputs");
  const receipt=verifyOwnDeploymentHeartbeat(snapshot(Date.now()),SHA,SHA);
  const marker="MAST_OWN_DEPLOYMENT_HEARTBEAT=";
  const env={PATH:process.env.PATH,DEPLOYED_SHA:SHA,GITHUB_REPOSITORY:"owner/fixture",GITHUB_RUN_ID:"4",GITHUB_OUTPUT:output};
  for (const [body,expected] of [
    ["noise\n",false],
    [marker+JSON.stringify(receipt)+"\n"+marker+JSON.stringify(receipt),false],
    [marker+JSON.stringify({...receipt,lastTickAt:new Date(Date.now()-120_000).toISOString()}),false],
    [marker+JSON.stringify({...receipt,ecosystemSmokeEligibility:"ready"}),false],
    [marker+JSON.stringify(receipt),true],
  ]) {
    await writeFile(path.join(cwd,"worker-api-smoke.log"),body);
    const r=spawnSync("python3",["-c",python],{cwd,env,encoding:"utf8",timeout:5_000});
    assert.equal(r.status===0,expected,r.stderr+r.stdout);
  }
  const attestation=JSON.parse(await readFile(path.join(cwd,"deployment-attestation.json"),"utf8"));
  assert.equal(attestation.status,"production-deployment-and-own-worker-heartbeat-green");
  assert.equal(attestation.ecosystem_smoke,"not_run");
  assert.equal(attestation.release_decision,"unverified");
  assert.equal(attestation.ecosystem_smoke_eligibility,"deferred-standby");
  assert.equal((await readFile(output,"utf8")).trim(),"ecosystem_smoke_eligibility=deferred-standby");
});
