import test from "node:test";
import assert from "node:assert/strict";
import { advanceRamsPower } from "../src/rams-power-control.js";

function fixture() {
  let saved = null, status = "HEALTHY", gate = {state:"idle",currentBootId:"a".repeat(32),dependenciesReady:true};
  const sends = [];
  const io = {
    provider: async () => ({status}), gate: async () => ({...gate}),
    ready: async () => gate.dependenciesReady && gate.state !== "drain",
    persist: async (next) => {saved=next},
    change: async (action,token,boot) => {
      assert.equal(boot,gate.currentBootId);
      if(action==="acquire"){
        gate={...gate,state:"drain",token,bootId:boot};
        return {safe:true,token,currentBootId:boot};
      }
      assert.equal(token,gate.token);
      gate={state:"idle",currentBootId:boot,dependenciesReady:true};
      return {released:true,currentBootId:boot};
    },
    send: async (action) => {assert.ok(saved); sends.push(action)},
  };
  return {io,sends,get saved(){return saved},set status(v){status=v},get gate(){return gate},set gate(v){gate=v}};
}

test("one controlled pause, provider terminal proof, cold authenticated release",async()=>{
  const f=fixture();
  let result=await advanceRamsPower("pause",f.saved,f.io);
  assert.equal(result.pending,true); assert.deepEqual(f.sends,["pause"]);
  assert.equal(f.saved.phase,"pause_sent");
  assert.equal((await advanceRamsPower("pause",f.saved,f.io)).reason,"pause-outcome-unverified");
  assert.deepEqual(f.sends,["pause"]);
  f.status="PAUSED";
  assert.equal((await advanceRamsPower("pause",f.saved,f.io)).state,"standby");
  assert.equal(f.saved.phase,"paused");
  await advanceRamsPower("resume",f.saved,f.io);
  assert.deepEqual(f.sends,["pause","resume"]);
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"resume-outcome-unverified");
  f.status="HEALTHY";
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"cold-boot-not-verified");
  f.gate={...f.gate,currentBootId:"b".repeat(32),dependenciesReady:false};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"authenticated-readiness-unverified");
  f.gate={...f.gate,dependenciesReady:true};
  result=await advanceRamsPower("resume",f.saved,f.io);
  assert.equal(result.state,"online"); assert.equal(f.saved,null);
});

test("lost pause or resume response cannot repeat mutation",async()=>{
  const f=fixture();
  f.io.send=async action=>{f.sends.push(action);throw new Error("timeout")};
  await assert.rejects(advanceRamsPower("pause",f.saved,f.io));
  await advanceRamsPower("pause",f.saved,f.io);
  assert.deepEqual(f.sends,["pause"]);
  f.status="PAUSED"; await advanceRamsPower("pause",f.saved,f.io);
  await assert.rejects(advanceRamsPower("resume",f.saved,f.io));
  await advanceRamsPower("resume",f.saved,f.io);
  assert.deepEqual(f.sends,["pause","resume"]);
});

test("unconfirmed persistence never sends provider mutation",async()=>{
  const f=fixture();
  const persist=f.io.persist;
  f.io.persist=async intent=>{if(intent?.phase==="pause_sent")throw new Error("durability unavailable");await persist(intent)};
  await assert.rejects(advanceRamsPower("pause",f.saved,f.io));
  assert.deepEqual(f.sends,[]);
  assert.equal(f.gate.state,"drain");
  // A concurrent wake must not clear an admission that another process may
  // still acquire. Once persistence is restored, finish the exact pause then wake.
  f.io.persist=persist;
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"pause-awaiting-provider");
  assert.deepEqual(f.sends,["pause"]);
  f.status="PAUSED"; await advanceRamsPower("resume",f.saved,f.io);
  assert.deepEqual(f.sends,["pause","resume"]);
  f.status="HEALTHY"; f.gate={...f.gate,currentBootId:"b".repeat(32)};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).state,"online");
});

test("provider pause or foreign writer never permits drain",async()=>{
  const f=fixture();
  f.gate={...f.gate,state:"work",bootId:"other"};
  assert.equal((await advanceRamsPower("pause",f.saved,f.io)).reason,"power-gate-not-idle");
  assert.deepEqual(f.sends,[]);
  f.status="PAUSED";
  assert.equal((await advanceRamsPower("observe-resume",null,f.io)).state,"standby");
  assert.deepEqual(f.sends,[]);
});

test("external authorized wake is observed without a second provider resume",async()=>{
  const f=fixture();
  await advanceRamsPower("pause",f.saved,f.io);
  f.status="PAUSED";await advanceRamsPower("pause",f.saved,f.io);
  assert.equal((await advanceRamsPower("observe-resume",f.saved,f.io)).state,"standby");
  f.status="HEALTHY";f.gate={...f.gate,currentBootId:"c".repeat(32)};
  assert.equal((await advanceRamsPower("observe-resume",f.saved,f.io)).state,"online");
  assert.deepEqual(f.sends,["pause"]);
});


test("guarded HIVE wake before pause observation waits for exact terminal provider evidence",async()=>{
  const f=fixture();
  await advanceRamsPower("pause",f.saved,f.io);
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"prior-pause-not-settled");
  assert.deepEqual(f.sends,["pause"]);
  f.status="PAUSED";
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"resume-awaiting-provider");
  assert.deepEqual(f.sends,["pause","resume"]);
  f.status="HEALTHY"; f.gate={...f.gate,currentBootId:"c".repeat(32)};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).state,"online");
  assert.equal(f.saved,null);
});


test("pre-POST fencing can reconcile only an authenticated new idle boot",async()=>{
  const f=fixture();
  f.io.change=async()=>({safe:false});
  assert.equal((await advanceRamsPower("pause",f.saved,f.io)).reason,"durable-idle-not-certified");
  assert.equal(f.saved.phase,"fencing");
  f.gate={...f.gate,currentBootId:"c".repeat(32),dependenciesReady:false};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"authenticated-readiness-unverified");
  f.gate={...f.gate,dependenciesReady:true,state:"drain",token:f.saved.token,bootId:f.saved.bootId};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).reason,"fence-boot-or-intent-changed");
  assert.equal(f.saved.phase,"fencing");
  f.gate={state:"idle",currentBootId:"c".repeat(32),dependenciesReady:true};
  assert.equal((await advanceRamsPower("resume",f.saved,f.io)).state,"online");
  assert.equal(f.saved,null);
  assert.deepEqual(f.sends,[]);
});

test("pre-POST reboot does not initiate a new pause in the same attempt",async()=>{
  const f=fixture();
  f.io.change=async()=>({safe:false});
  await advanceRamsPower("pause",f.saved,f.io);
  f.gate={state:"idle",currentBootId:"d".repeat(32),dependenciesReady:true};
  assert.equal((await advanceRamsPower("pause",f.saved,f.io)).reason,"pre-pause-reboot-reconciled");
  assert.equal(f.saved,null);
  assert.deepEqual(f.sends,[]);
});
