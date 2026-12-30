import test from "node:test";
import assert from "node:assert/strict";
import {createVaultRuntimeLane,budgetedVaultFetch,VAULT_IDLE_CADENCE_MS} from "../src/vault-runtime-lane.js";
function fixture(){
 let time=0,trace=[],wake="none",hold=false,activeResolve=null,budget=new AbortController();
 const methods=["writePlan","freezeRole","drainLocal","openLocal","thawRole","claimPause","dispatchPause","observePause"];
 const io={enabled:true,authorizeWake:async()=>true,...Object.fromEntries(methods.map(k=>[k,async()=>trace.push(k)]))};
 const lane=createVaultRuntimeLane({wake:async args=>{trace.push(args?"guarded-wake":"legacy-wake");if(activeResolve)await new Promise(r=>activeResolve=r);return wake;},
  createIdle:async()=>{trace.push("create");return io;},advanceIdle:async g=>{trace.push("advance");await g.writePlan({});return {state:"progress",providerPauseSafe:false};},
  authorizeIdle:async()=>{trace.push("check");if(hold)throw Error("operator");},now:()=>time,budget:()=>budget.signal});
 return {lane,trace,io,budget,setWake:v=>wake=v,tick:(v=VAULT_IDLE_CADENCE_MS)=>time+=v,setHold:v=>hold=v,
  makePending:()=>activeResolve=true,release:()=>{const r=activeResolve;activeResolve=null;r();}};
}
const enabled={wakeEnabled:true,idleEnabled:true,schedulerEnabled:true};
test("disabled idle preserves legacy wake and never instantiates idle authority",async()=>{
 const f=fixture();await f.lane.run({wakeEnabled:true});assert.deepEqual(f.trace,["legacy-wake"]);
 await f.lane.run({wakeEnabled:false,idleEnabled:false});await f.lane.run({...enabled,maintenance:true});assert.deepEqual(f.trace,["legacy-wake"]);
});
test("enabled mode cannot fall back to legacy when wake or permit missing",async()=>{
 const f=fixture();await f.lane.run({idleEnabled:true});assert.deepEqual(f.trace,[]);delete f.io.authorizeWake;
 await f.lane.run(enabled);assert.deepEqual(f.trace,["create"]);assert.equal(f.lane.status().state,"held");
});
test("single asynchronous lane, no overlap or same-step idle following wake",async()=>{
 const f=fixture();f.makePending();f.setWake("processed");const first=f.lane.run(enabled);
 await new Promise(r=>setImmediate(r));assert.equal(f.lane.status().active,true);await f.lane.run(enabled);
 assert.deepEqual(f.trace,["create","guarded-wake"]);f.release();await first;assert.equal(f.lane.status().active,false);assert.ok(!f.trace.includes("advance"));
});
test("blocked owner wake can reconcile idle once per cadence, operator checked before mutation",async()=>{
 const f=fixture();f.setWake("blocked");await f.lane.run(enabled);
 assert.deepEqual(f.trace,["create","guarded-wake","check","advance","check","writePlan"]);
 await f.lane.run(enabled);assert.equal(f.trace.filter(x=>x==="advance").length,1);
 f.tick();f.setHold(true);await f.lane.run(enabled);assert.equal(f.trace.filter(x=>x==="writePlan").length,1);assert.equal(f.lane.status().state,"held");
 f.tick();f.setHold(false);await f.lane.run({...enabled,schedulerEnabled:false});assert.equal(f.trace.filter(x=>x==="writePlan").length,1);
});
test("aborted fetch never launches or races work and mutation remains held",async()=>{
 const c=new AbortController();let n=0;const bounded=budgetedVaultFetch(c.signal,async()=>{n++;});c.abort();
 assert.throws(()=>bounded("https://example.invalid"),/budget/);assert.equal(n,0);
 const f=fixture();f.budget.abort();await f.lane.run(enabled);assert.equal(f.trace.includes("writePlan"),false);assert.equal(f.lane.status().state,"held");
});
