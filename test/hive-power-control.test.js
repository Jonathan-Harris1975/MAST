import test from "node:test";
import assert from "node:assert/strict";
import { advanceHivePower, hiveIdleObservation, HIVE_IDLE_COOLDOWN_MS, hiveScheduleHold,
  unresolvedHiveWake, verifyHiveRelease, validHivePowerGate } from "../src/hive-power-control.js";

const uuid=n=>String(n).repeat(8)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(12);
const serviceId=uuid(1),deploymentId=uuid(2),instanceId=uuid(3),newInstanceId=uuid(4);
const bootId="a".repeat(32),newBootId="b".repeat(32),releaseHash="c".repeat(64),drainToken="d".repeat(32);
const at=Date.parse("2026-12-29T12:00:00.000Z"), pausedAt=new Date(at).toISOString();
const expectedRelease={deploymentId,releaseHash};
const prior={ok:true,version:1,state:"admitting",revision:7,bootId,deploymentId,instanceId,releaseHash,
  drainToken:null,pausedAt:null,activeSessions:0,pendingWork:0};
const observing={...prior,state:"observing",revision:0,bootId:null,deploymentId:null,instanceId:null,releaseHash:null};
const evidence={serviceId,deploymentId,releaseHash};
const provider=(status="HEALTHY",instance=instanceId,latest=deploymentId)=>({
  service:{id:serviceId,status,active_deployment_id:deploymentId,latest_deployment_id:latest,paused_at:pausedAt},
  instances:{offset:0,count:status==="PAUSED"?0:1,instances:status==="PAUSED"?[]:
    [{id:instance,service_id:serviceId,xyz_deployment_id:deploymentId,status:"HEALTHY"}]},
});
const boot=(id=bootId)=>({ok:true,version:1,bootId:id,workCustodyEnabled:true,paidAuthorityInactive:true});
function fixture({gate=prior,providerState=provider(),bootState=boot(),proof=evidence,owner=true,
  hold=()=>null,ready=true,fail=null,wake=true}={}){
 let g={...gate},state=providerState,configuredBoot=bootState,clock=at;
 let reads=0;const actions=[];
 const io={serviceId,expectedRelease,now:()=>clock,async status(){return g;},
   async assertOwner(){if(!owner)throw Error("wrong-owner");},
   async provider(){reads++;return typeof state==="function"?state(reads):state;},
   async releaseProof(){return proof;},async boot(){return configuredBoot;},async ready(){return ready;},
   async hold(){return hold(actions);},async wakeStillRequested(){return wake;},
   async action(action,body){
     assert.equal(body.revision,g.revision);
     actions.push({action,body});
     const next={...g,revision:g.revision+1};
     if(action==="adopt") Object.assign(next,body,{state:"admitting",revision:g.revision+1});
     if(action==="freeze")Object.assign(next,{state:"frozen",drainToken:body.drainToken});
     if(action==="cancel")Object.assign(next,{state:"admitting",drainToken:null});
     if(action==="pause")next.state="pause_claimed";
     if(action==="paused")Object.assign(next,{state:"paused",pausedAt:body.pausedAt});
     if(action==="resume")next.state="resume_claimed";
     if(action==="reopen")Object.assign(next,{state:"admitting",bootId:body.newBootId,instanceId:body.newInstanceId,
       drainToken:null,pausedAt:null});
     g=next;
     if(action===fail)throw Error("ambiguous-after-CAS");
     return g;
   }};
 return {io,actions,get gate(){return g;},setGate:v=>{g=v;},setProvider:v=>{state=v;},
  setBoot:v=>{configuredBoot=v;},setTime:v=>{clock=v;}};
}
const matured=gate=>({identity:[gate.revision,gate.bootId,gate.deploymentId,gate.instanceId,gate.releaseHash].join(":"),
  since:at-HIVE_IDLE_COOLDOWN_MS});
const frozen={...prior,state:"frozen",drainToken};
const claimed={...frozen,state:"pause_claimed"};
const paused={...claimed,state:"paused",pausedAt};
const resumed={...paused,state:"resume_claimed"};

test("real scoped service/instance response is insufficient; no release inference from configured pins",async()=>{
 assert.equal(verifyHiveRelease(provider(),serviceId,expectedRelease,null),null);
 const f=fixture({proof:null});
 assert.equal((await advanceHivePower(f.io,{pause:true,observation:matured(prior)})).reason,"hive-provider-release-proof-unavailable");
 assert.deepEqual(f.actions,[]);
 for(const wrong of [{...evidence,releaseHash:"0".repeat(64)},{...evidence,deploymentId:uuid(9)},
    {...evidence,serviceId:uuid(9)}, {...evidence,definition:{}}]){
   assert.equal(verifyHiveRelease(provider(),serviceId,expectedRelease,wrong),null);
 }
 assert.equal(verifyHiveRelease(provider("HEALTHY",instanceId,uuid(9)),serviceId,expectedRelease,evidence),null);
});
test("explicit fresh adoption with complete zero gate and verified owner only",async()=>{
 const f=fixture({gate:observing});
 assert.equal((await advanceHivePower(f.io)).state,"blocked");assert.equal(f.actions.length,0);
 assert.equal((await advanceHivePower(f.io,{adopt:true})).state,"healthy");
 assert.deepEqual(f.actions.map(v=>v.action),["adopt"]);assert.equal(f.gate.state,"admitting");
 for(const bad of [fixture({gate:{...observing,pendingWork:1}}),fixture({gate:observing,owner:false}),
    fixture({gate:observing,hold:()=>"due-job"}),fixture({gate:observing,bootState:{...boot(),paidAuthorityInactive:false}})]){
   assert.notEqual((await advanceHivePower(bad.io,{adopt:true})).state,"healthy");assert.equal(bad.actions.length,0);
 }
});
test("same zero gate revision must be observed for full cooldown; any mutation or demand resets",()=>{
 const initial=hiveIdleObservation(null,prior,at,false);
 assert.equal(initial.eligible,false);
 assert.equal(hiveIdleObservation(initial.observation,prior,at+HIVE_IDLE_COOLDOWN_MS-1,false).eligible,false);
 assert.equal(hiveIdleObservation(initial.observation,prior,at+HIVE_IDLE_COOLDOWN_MS,false).eligible,true);
 for(const gate of [{...prior,revision:8},{...prior,activeSessions:1},{...prior,pendingWork:1},frozen])
  assert.equal(hiveIdleObservation(initial.observation,gate,at+HIVE_IDLE_COOLDOWN_MS,false).eligible,false);
 assert.equal(hiveIdleObservation(initial.observation,prior,at+HIVE_IDLE_COOLDOWN_MS,true).observation,null);
});
test("idle freeze, one-shot pause, actual PAUSED, wake, new boot reopen only",async()=>{
 const f=fixture();
 const initial=await advanceHivePower(f.io,{pause:true});assert.equal(initial.state,"healthy");
 f.setTime(at+HIVE_IDLE_COOLDOWN_MS);
 assert.equal((await advanceHivePower(f.io,{pause:true,observation:initial.observation})).state,"starting");
 assert.deepEqual(f.actions.map(v=>v.action),["freeze","pause"]);
 assert.equal((await advanceHivePower(f.io)).reason,"hive-pause-readback-unverified");
 assert.equal(f.actions.length,2);
 f.setProvider(provider("PAUSED"));
 assert.equal((await advanceHivePower(f.io)).state,"paused");
 assert.equal((await advanceHivePower(f.io)).state,"paused");
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"starting");
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"starting"); // provider still paused
 assert.deepEqual(f.actions.map(v=>v.action),["freeze","pause","paused","resume"]);
 f.setProvider(provider("HEALTHY",newInstanceId));f.setBoot(boot(newBootId));
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"healthy");
 assert.deepEqual(f.actions.map(v=>v.action),["freeze","pause","paused","resume","reopen"]);
 assert.equal(f.gate.bootId,newBootId);assert.equal(f.gate.drainToken,null);
});
test("warm demand and active work never freeze, accepted schedule race cancels only known-unsent gate",async()=>{
 for(const opts of [{gate:{...prior,activeSessions:1}},{gate:{...prior,pendingWork:1}},{hold:()=>"pending-command"}]){
   const f=fixture(opts);
   assert.equal((await advanceHivePower(f.io,{pause:true,observation:matured(prior)})).state,"healthy");
   assert.equal(f.actions.length,0);
 }
 const f=fixture({hold:actions=>actions.length?"scheduled-work":null});
 assert.equal((await advanceHivePower(f.io,{pause:true,observation:matured(prior)})).state,"healthy");
 assert.deepEqual(f.actions.map(v=>v.action),["freeze","cancel"]);
 const wake=fixture();
 assert.equal((await advanceHivePower(wake.io,{pause:true,wake:true,observation:matured(prior)})).state,"healthy");
 assert.equal(wake.actions.length,0);
});
test("after unknown provider mutation no replay/cancel; restart reconciles only exact status",async()=>{
 const f=fixture({fail:"pause"});
 assert.equal((await advanceHivePower(f.io,{pause:true,observation:matured(prior)})).state,"unknown");
 assert.equal(f.gate.state,"pause_claimed");
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"unknown");
 assert.deepEqual(f.actions.map(v=>v.action),["freeze","pause"]);
 const cold=fixture({gate:paused,providerState:provider("PAUSED"),fail:"resume"});
 assert.equal((await advanceHivePower(cold.io,{wake:true})).state,"unknown");
 assert.equal((await advanceHivePower(cold.io,{wake:true})).state,"starting");
 assert.deepEqual(cold.actions.map(v=>v.action),["resume"]);
});
test("deployment drift after freeze never cancels to unsafe admission or sends provider mutation",async()=>{
 const drift=fixture({providerState:n=>n===1?provider():provider("HEALTHY",instanceId,uuid(9))});
 assert.equal((await advanceHivePower(drift.io,{pause:true,observation:matured(prior)})).reason,"hive-frozen-provider-drift");
 assert.deepEqual(drift.actions.map(v=>v.action),["freeze"]);
 const staged=fixture({gate:frozen});
 assert.equal((await advanceHivePower(staged.io)).state,"healthy");
 assert.deepEqual(staged.actions.map(v=>v.action),["cancel"]);
});
test("reopen rejects same boot or instance, different deployment, false readiness and old pause epoch",async()=>{
 for(const opts of [
  {providerState:provider("HEALTHY",newInstanceId),bootState:boot()},
  {providerState:provider("HEALTHY",instanceId),bootState:boot(newBootId)},
  {providerState:provider("HEALTHY",newInstanceId,uuid(9)),bootState:boot(newBootId)},
  {providerState:provider("HEALTHY",newInstanceId),bootState:boot(newBootId),ready:false},
 ]){
  const f=fixture({gate:resumed,...opts});
  assert.notEqual((await advanceHivePower(f.io,{wake:true})).state,"healthy");
  assert.equal(f.actions.length,0);
 }
 const changed=provider("PAUSED");changed.service.paused_at=new Date(at-100).toISOString();
 const f=fixture({gate:paused,providerState:changed});
 assert.equal((await advanceHivePower(f.io,{wake:true})).reason,"hive-paused-provider-drift");assert.equal(f.actions.length,0);
 const denied=fixture({gate:paused,providerState:provider("PAUSED"),wake:false});
 assert.equal((await advanceHivePower(denied.io,{wake:true})).state,"paused");assert.equal(denied.actions.length,0);
});
test("native Sleeping, unknown or malformed counts/identity are not provider pause authority",async()=>{
 for(const opts of [{providerState:provider("SLEEPING")},{gate:{...prior,pendingWork:-1}},
   {gate:{...prior,releaseHash:"bad"}},{gate:{...prior,drainToken}}, {gate:{...paused,activeSessions:1}}]){
  const f=fixture(opts);
  assert.notEqual((await advanceHivePower(f.io,{pause:true,observation:matured(prior)})).state,"healthy");
  assert.equal(f.actions.length,0);
 }
 assert.equal(validHivePowerGate({...prior,extra:true}),false);
});
test("every schedule and unknown active lane protects HIVE without affecting unrelated AIMS work",()=>{
 const hive={id:"h",requiredServices:["hive"],schedule:{type:"weekly"}};
 const aims={id:"a",requiredServices:["aims"],schedule:{type:"weekly"}};
 const source={id:"child",schedule:{type:"posttrigger",sourceJobId:"h"}};
 const base={catalogue:[hive,aims,source],activeJobIds:[],state:{recentResults:[]},at:new Date(at),isDue:()=>false};
 assert.equal(hiveScheduleHold({...base,activeJobIds:["a"]}),null);
 assert.equal(hiveScheduleHold({...base,activeJobIds:["h"]}),"hive-idle-active-or-unknown-job");
 assert.equal(hiveScheduleHold({...base,activeJobIds:["unknown"]}),"hive-idle-active-or-unknown-job");
 assert.equal(hiveScheduleHold({...base,isDue:(job,time)=>job===source&&time.getTime()===at+300_000}),"hive-idle-schedule-protected");
 assert.equal(hiveScheduleHold({...base,state:{recentResults:[{job:"h",runKey:"run",ok:null}]}}),"hive-idle-uncertain-work");
});
test("unknown or expired unverified wake demand blocks idle; exact healthy receipt only settles expired mailbox",()=>{
 const value={version:1,service:"hive",requestId:"f".repeat(32),requestedAt:new Date(at-120_000).toISOString(),expiresAt:new Date(at).toISOString()};
 const request={etag:"a",value};
 const receipt={etag:"b",value:{version:1,service:"hive",requestId:value.requestId,observedAt:new Date(at-10).toISOString(),state:"healthy"}};
 assert.equal(unresolvedHiveWake(null,null,at),false);
 assert.equal(unresolvedHiveWake(request,receipt,at-1),true);
 assert.equal(unresolvedHiveWake(request,null,at),true);
 assert.equal(unresolvedHiveWake(request,receipt,at),false);
 assert.equal(unresolvedHiveWake({...request,value:{...value,service:"other"}},receipt,at),true);
 assert.equal(unresolvedHiveWake(request,{...receipt,value:{...receipt.value,state:"unknown"}},at),true);
});
