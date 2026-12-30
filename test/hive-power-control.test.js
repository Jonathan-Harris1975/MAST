import test from "node:test";
import assert from "node:assert/strict";
import { advanceHivePower, hiveIdleObservation, HIVE_IDLE_COOLDOWN_MS, hiveScheduleHold,
  unresolvedHiveWake, verifyHiveRelease, validHivePowerGate, hiveRolloutSelection, hiveIdlePauseEnabled } from "../src/hive-power-control.js";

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
  hold=()=>null,ready=true,fail=null,wake=true,expected=expectedRelease,autoResume=false,autoProof=null}={}){
 let g={...gate},state=providerState,configuredBoot=bootState,clock=at;
 let reads=0;const actions=[];
 const io={serviceId,expectedRelease:expected,now:()=>clock,async status(){return g;},
   async assertOwner(){if(!owner)throw Error("wrong-owner");},
   async provider(){reads++;return typeof state==="function"?state(reads):state;},
   autoResume,async autoResumeProof(){return typeof autoProof==="function"?autoProof():autoProof;},async releaseProof(){return typeof proof==="function"?proof():proof;},async boot(){return configuredBoot;},async ready(){return ready;},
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
     if(action==="prepare-rollout")Object.assign(next,{state:"rollout_frozen",drainToken:body.drainToken});
     if(action==="commit-rollout")next.state="rollout_committed";
     if(action==="cancel-rollout")Object.assign(next,{state:"admitting",drainToken:null});
     if(action==="rebind-rollout"||action==="auto-resume-rebind")Object.assign(next,{state:"admitting",drainToken:null,pausedAt:null,
       bootId:body.newBootId,instanceId:body.newInstanceId,deploymentId:body.newDeploymentId,releaseHash:body.newReleaseHash});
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
test("warm adoption remains admitting after the idle cooldown until explicit pause selection",async()=>{
 const env={HIVE_POWER_CUSTODY_ENABLED:"true",HIVE_POWER_RELEASE_PROOF_ENABLED:"true"};
 const f=fixture({gate:observing});
 assert.equal(hiveIdlePauseEnabled(env),false);
 assert.equal((await advanceHivePower(f.io,{adopt:true,pause:hiveIdlePauseEnabled(env)})).state,"healthy");
 for(const flag of [undefined,"false","TRUE","1"," true "]){
  const selected={...env,HIVE_POWER_IDLE_PAUSE_ENABLED:flag};
  assert.equal(hiveIdlePauseEnabled(selected),false);
  f.setTime(at+10*HIVE_IDLE_COOLDOWN_MS);
  const result=await advanceHivePower(f.io,{adopt:true,pause:hiveIdlePauseEnabled(selected),observation:matured(f.gate)});
  assert.equal(result.state,"healthy");assert.equal(result.observation,null);
 }
 assert.equal(f.gate.state,"admitting");assert.deepEqual(f.actions.map(a=>a.action),["adopt"]);
 assert.equal(hiveIdlePauseEnabled({...env,HIVE_POWER_IDLE_PAUSE_ENABLED:"true",HIVE_POWER_RELEASE_PROOF_ENABLED:"false"}),false);
 assert.equal(hiveIdlePauseEnabled({...env,HIVE_POWER_IDLE_PAUSE_ENABLED:"true",HIVE_POWER_CUSTODY_ENABLED:"false"}),false);
 assert.equal(hiveIdlePauseEnabled({...env,HIVE_POWER_IDLE_PAUSE_ENABLED:"true"}),true);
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

const rolloutId="e".repeat(32);
const roll=phase=>({enabled:true,id:rolloutId,phase});
const rolloutFrozen={...prior,state:"rollout_frozen",revision:8,drainToken:rolloutId};
const rolloutCommitted={...rolloutFrozen,state:"rollout_committed",revision:9};
const nextDeployment=uuid(8),nextHash="9".repeat(64);
const nextProof={serviceId,deploymentId:nextDeployment,releaseHash:nextHash};
const nextExpected={deploymentId:nextDeployment,releaseHash:nextHash};
const nextProvider=(instance=newInstanceId)=>({
 service:{id:serviceId,status:"HEALTHY",active_deployment_id:nextDeployment,latest_deployment_id:nextDeployment},
 instances:{offset:0,count:1,instances:[{id:instance,service_id:serviceId,xyz_deployment_id:nextDeployment,status:"HEALTHY"}]},
});
test("owner rollout requires exact explicit phase/token and leaves ordinary idle power disabled",async()=>{
 assert.equal(hiveRolloutSelection({}),null);
 assert.equal(hiveRolloutSelection({HIVE_POWER_ROLLOUT_ENABLED:"false"}),null);
 assert.notEqual(hiveRolloutSelection({HIVE_POWER_ROLLOUT_ENABLED:"typo"}),null);
 assert.deepEqual(hiveRolloutSelection({HIVE_POWER_ROLLOUT_ENABLED:"true",HIVE_POWER_ROLLOUT_ID:rolloutId,
   HIVE_POWER_ROLLOUT_PHASE:"prepare"}),roll("prepare"));
 for(const selection of [hiveRolloutSelection({HIVE_POWER_ROLLOUT_ENABLED:"typo"}),
   {enabled:false,id:rolloutId,phase:"prepare"},roll("automatic"),{...roll("prepare"),id:"invalid"}]){
   const f=fixture();
   assert.equal((await advanceHivePower(f.io,{rollout:selection,pause:true,observation:matured(prior)})).state,"blocked");
   assert.equal(f.actions.length,0);
 }
 const f=fixture();
 assert.equal((await advanceHivePower(f.io,{rollout:roll("commit"),pause:true,observation:matured(prior)})).state,"healthy");
 assert.equal(f.actions.length,0);
});
test("explicit prepare and commit are separate exact CAS and never submit provider mutation",async()=>{
 const f=fixture();
 assert.equal((await advanceHivePower(f.io,{rollout:roll("prepare")})).reason,"hive-rollout-frozen");
 assert.equal(f.gate.state,"rollout_frozen");assert.equal(f.gate.drainToken,rolloutId);
 assert.equal((await advanceHivePower(f.io,{rollout:roll("prepare"),wake:true})).reason,"hive-rollout-awaiting-commit-or-cancel");
 assert.deepEqual(f.actions.map(x=>x.action),["prepare-rollout"]);
 assert.equal((await advanceHivePower(f.io,{rollout:roll("commit")})).reason,"hive-rollout-committed-awaiting-owner-deployment");
 assert.equal(f.gate.state,"rollout_committed");
 assert.equal((await advanceHivePower(f.io,{rollout:roll("commit"),wake:true})).state,"starting");
 assert.equal((await advanceHivePower(f.io,{rollout:roll("cancel")})).state,"starting");
 assert.deepEqual(f.actions.map(x=>x.action),["prepare-rollout","commit-rollout"]);
});
test("active session/work or HIVE schedule/wake protects rollout prepare and commit",async()=>{
 for(const opts of [{gate:{...prior,activeSessions:1}},{gate:{...prior,pendingWork:1}},
  {hold:()=>"scheduled-job"},{hold:()=>"owner-wake"}]){
   const f=fixture(opts);
   assert.equal((await advanceHivePower(f.io,{rollout:roll("prepare")})).reason,"hive-rollout-work-protected");
   assert.equal(f.actions.length,0);
 }
 const directWake=fixture();
 assert.equal((await advanceHivePower(directWake.io,{rollout:roll("prepare"),wake:true})).reason,"hive-rollout-work-protected");
 assert.equal(directWake.actions.length,0);
 const directCommit=fixture({gate:rolloutFrozen});
 assert.equal((await advanceHivePower(directCommit.io,{rollout:roll("commit"),wake:true})).state,"blocked");
 assert.equal(directCommit.actions.length,0);
 const held=fixture({gate:rolloutFrozen,hold:()=>"new-owner-wake"});
 assert.equal((await advanceHivePower(held.io,{rollout:roll("commit")})).state,"blocked");
 assert.equal(held.actions.length,0);
 const race=fixture({providerState:n=>n===1?provider():provider("HEALTHY",instanceId,uuid(9))});
 assert.equal((await advanceHivePower(race.io,{rollout:roll("prepare")})).reason,"hive-rollout-prepare-readback-unverified");
 assert.equal(race.actions.length,0);
});
test("known-unsent cancel is explicit exact old identity and unavailable after commit",async()=>{
 const f=fixture({gate:rolloutFrozen,hold:()=>"waiting-login"});
 assert.equal((await advanceHivePower(f.io,{rollout:roll("cancel")})).reason,"hive-rollout-known-unsent-cancelled");
 assert.deepEqual(f.actions.map(x=>x.action),["cancel-rollout"]);
 const drift=fixture({gate:rolloutFrozen,bootState:boot(newBootId)});
 assert.equal((await advanceHivePower(drift.io,{rollout:roll("cancel")})).state,"unknown");
 assert.equal(drift.actions.length,0);
 const committed=fixture({gate:rolloutCommitted});
 assert.equal((await advanceHivePower(committed.io,{rollout:roll("cancel")})).state,"starting");
 assert.equal(committed.actions.length,0);
});
test("durable rollout gate holds ordinary wake and idle with missing/mismatched owner flags",async()=>{
 for(const gate of [rolloutFrozen,rolloutCommitted]){
   assert.equal(validHivePowerGate(gate),true);
   for(const selection of [null,{...roll("rebind"),id:"f".repeat(32)},{...roll("rebind"),enabled:false}]){
     const f=fixture({gate});
     assert.equal((await advanceHivePower(f.io,{rollout:selection,wake:true,pause:true})).state,"blocked");
     assert.equal(f.actions.length,0);
   }
 }
});
test("rebind requires matching owner token, distinct actual deployment/hash/boot/instance and auth readiness",async()=>{
 const opts={gate:rolloutCommitted,providerState:nextProvider(),bootState:boot(newBootId),proof:nextProof,expected:nextExpected};
 const f=fixture({...opts,hold:()=>"queued-login"});
 assert.equal((await advanceHivePower(f.io,{rollout:roll("rebind"),wake:true})).reason,"hive-rollout-new-release-rebound");
 assert.deepEqual(f.actions.map(x=>x.action),["rebind-rollout"]);
 assert.equal(f.gate.state,"admitting");assert.equal(f.gate.bootId,newBootId);
 assert.equal(f.gate.deploymentId,nextDeployment);assert.equal(f.gate.releaseHash,nextHash);
 const repeated=await advanceHivePower(f.io,{rollout:roll("rebind"),wake:true});
 assert.equal(repeated.state,"healthy");assert.equal(f.actions.length,1);
 for(const bad of [
  {bootState:boot()},{providerState:nextProvider(instanceId)},{ready:false},{proof:null},
  {proof:{...nextProof,releaseHash},expected:{...nextExpected,releaseHash}},
  {providerState:provider("HEALTHY",newInstanceId),proof:{...evidence,releaseHash:nextHash},expected:{...expectedRelease,releaseHash:nextHash}},
  {providerState:n=>n===1?nextProvider():provider("HEALTHY",newInstanceId)},
 ]){
  const g=fixture({...opts,...bad});
  assert.notEqual((await advanceHivePower(g.io,{rollout:roll("rebind"),wake:true})).state,"healthy");
  assert.equal(g.actions.length,0);
 }
});
test("lost rollout transition responses are reconciled from durable state, never blindly replayed",async()=>{
 const prep=fixture({fail:"prepare-rollout"});
 assert.equal((await advanceHivePower(prep.io,{rollout:roll("prepare")})).state,"unknown");
 assert.equal((await advanceHivePower(prep.io,{rollout:roll("prepare")})).state,"starting");
 assert.equal(prep.actions.length,1);
 const commit=fixture({gate:rolloutFrozen,fail:"commit-rollout"});
 assert.equal((await advanceHivePower(commit.io,{rollout:roll("commit")})).state,"unknown");
 assert.equal((await advanceHivePower(commit.io,{rollout:roll("commit")})).state,"starting");
 assert.equal(commit.actions.length,1);
});

const successor=(id,instance)=>({
 service:{id:serviceId,status:"HEALTHY",active_deployment_id:id,latest_deployment_id:id,paused_at:pausedAt},
 instances:{offset:0,count:1,instances:[{id:instance,service_id:serviceId,xyz_deployment_id:id,status:"HEALTHY"}]}
});
test("automatic pinned-image resume follows verified durable identity through two successive deployments",async()=>{
 const id=uuid(5),h="e".repeat(64);
 let exact=null,auto={serviceId,deploymentId:id,releaseHash:h};
 const f=fixture({gate:resumed,providerState:successor(id,newInstanceId),bootState:boot(newBootId),
  proof:()=>exact,autoResume:true,autoProof:()=>auto});
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"healthy");
 assert.equal(f.gate.deploymentId,id);
 exact=auto;
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"healthy");
 const id2=uuid(6),h2="f".repeat(64),b2="e".repeat(32),i2=uuid(7);
 f.setGate({...f.gate,state:"resume_claimed",revision:f.gate.revision+4,drainToken:"a".repeat(32),pausedAt});
 f.setProvider(successor(id2,i2));f.setBoot(boot(b2));exact=null;auto={serviceId,deploymentId:id2,releaseHash:h2};
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"healthy");
 assert.equal(f.gate.deploymentId,id2);
 exact=auto;
 assert.equal((await advanceHivePower(f.io,{wake:true})).state,"healthy");
 assert.deepEqual(f.actions.map(x=>x.action),["auto-resume-rebind","auto-resume-rebind"]);
});
test("no automatic rebind for missing proof, mismatched provider, old boot, disabled flag or ambiguous result",async()=>{
 const id=uuid(5),h="e".repeat(64),auto={serviceId,deploymentId:id,releaseHash:h};
 for(const overrides of [{autoProof:null},{autoProof:{...auto,deploymentId:uuid(9)}},{bootState:boot()},
  {autoResume:false},{ready:false},{gate:{...resumed,activeSessions:1}}]){
  const f=fixture({gate:resumed,providerState:successor(id,newInstanceId),bootState:boot(newBootId),
   proof:null,autoResume:true,autoProof:auto,...overrides});
  assert.notEqual((await advanceHivePower(f.io,{wake:true})).state,"healthy");assert.equal(f.actions.length,0);
 }
 const lost=fixture({gate:resumed,providerState:successor(id,newInstanceId),bootState:boot(newBootId),
  proof:null,autoResume:true,autoProof:auto,fail:"auto-resume-rebind"});
 assert.equal((await advanceHivePower(lost.io,{wake:true})).state,"unknown");
 assert.notEqual((await advanceHivePower(lost.io,{wake:true})).state,"healthy");
 assert.equal(lost.actions.length,1);
});
