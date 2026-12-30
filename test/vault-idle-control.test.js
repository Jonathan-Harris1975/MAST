import test from "node:test";
import assert from "node:assert/strict";
import {advanceVaultIdle,VAULT_IDLE_AFTER_MS} from "../src/vault-idle-control.js";
const roles=["vault-crypto","vault-transport"],cryptoRole=roles[0],transportRole=roles[1];
const NOW=Date.parse("2026-12-30T12:00:00Z"),at=(offset=0)=>new Date(NOW+offset).toISOString();
const uuid=n=>String(n).repeat(8)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(12);
const clone=structuredClone, id=n=>String(n).repeat(32), hash=n=>String(n).repeat(64);
function fixture(){
 let plan=null,seq=0,newIds=0,clock=NOW;const state={},claims={},deliveries={},freezes={},thaws={},trace=[],faults={};
 const demand={version:1,observedAt:at(),revision:hash(1),activeOwnerDemand:false,unresolvedOwnerDemand:false,idleSince:at(-VAULT_IDLE_AFTER_MS-1000),complete:true};
 const history={version:1,scope:"all-vault-boots-all-retained-operations",observedAt:at(),domains:Object.fromEntries(
  ["ingestion","claims","exports","provenance","relay"].map(k=>[k,{complete:true,unresolved:0,ambiguous:0}]))};
 for(let i=0;i<roles.length;i++){
  const r=roles[i],g={schema:"vault-durable-work/v1",role:r,bootId:id(i+1),epochId:id(i+3),revision:2,gateState:"admitting",active:0,
   lanes:r===cryptoRole?{seal:0,"owner-inbound":0,"owner-outbound":0}:{transport:0},durablyDrained:false,provider_pause_safe:false,
   observedAt:at(),gateUpdatedAt:at(-VAULT_IDLE_AFTER_MS-1000),lastWorkActivityAt:at(-VAULT_IDLE_AFTER_MS-1000),freezeAttemptId:null};
  state[r]={provider:{version:1,role:r,serviceId:uuid(i+1),deploymentId:uuid(i+3),instanceId:uuid(i+5),releaseHash:hash(i+1),
   manifestDigest:"sha256:"+hash(i+3),epochHash:hash(i+5),state:"healthy",privateVerified:true,activeInstances:1,pausedAt:null,observedAt:at()},
   gate:g,local:{observedAt:at(),evidence:{schema:"vault-lifecycle/v1",service:r,boot_id:g.bootId,intent_id:g.epochId,configured:true,
    admission:"open",active:0,phase:"open",locally_drained:false,provider_pause_safe:false,cross_service_ready:false}}};
 }
 const seen=()=>new Date(clock).toISOString();
 function setActive(role,lane,count){const g=state[role].gate;g.lanes[lane]=count;g.active=Object.values(g.lanes).reduce((a,b)=>a+b,0);
  g.durablyDrained=g.gateState==="frozen"&&g.active===0;}
 const io={enabled:true,restoreSameBootSupported:true,now:()=>clock,
  async assertOwner(){if(faults.owner)throw Error("not exclusive");},
  async readPlan(){return clone(plan);},
  async writePlan(value,cond){
   trace.push("plan:"+value.phase);assert.deepEqual(cond,plan?{IfMatch:plan.etag}:{IfNoneMatch:"*"});
   if(faults.cas)throw Error("CAS failed");plan={etag:"etag-"+(++seq),value:clone(value)};return {etag:plan.etag};
  },
  async readDemand(){return {...clone(demand),observedAt:seen()};},
  async readHistory(){return {...clone(history),observedAt:seen()};},
  async newIdentity(){return ("f"+String(++newIds)).padStart(32,"0");},
  async snapshot(role){const s=clone(state[role]);s.provider.observedAt=seen();s.gate.observedAt=seen();if(s.local)s.local.observedAt=seen();return s;},
  async readFreezeReceipt(role){return clone(freezes[role]??null);},
  async readThawReceipt(role){return clone(thaws[role]??null);},
  async freezeRole(role,expected,attemptId){
   trace.push("freeze:"+role);const g=state[role].gate;
   assert.deepEqual(expected,{bootId:g.bootId,epochId:g.epochId,revision:g.revision});assert.equal(g.gateState,"admitting");
   if(faults.freezeBefore===role)throw Error("freeze lost before fixture");
   Object.assign(g,{gateState:"frozen",revision:g.revision+1,durablyDrained:g.active===0,gateUpdatedAt:seen(),freezeAttemptId:attemptId});
   if(faults.freezeNoProof!==role)freezes[role]={schema:"vault-work-freeze/v1",role,attemptId,bootId:g.bootId,epochId:g.epochId,
    fromRevision:expected.revision,frozenRevision:g.revision,kind:"freeze",frozenAt:seen()};
   if(faults.freezeAfter===role)throw Error("freeze response lost fixture");
  },
  async drainLocal(role,body){
   trace.push("drain:"+role);const s=state[role],l=s.local.evidence;
   assert.equal(s.gate.gateState,"frozen");assert.equal(body.boot_id,l.boot_id);
   if(faults.drainBefore===role)throw Error("drain unknown");
   Object.assign(l,{phase:"drain",admission:"closed",intent_id:body.intent_id,locally_drained:l.active===0});
   if(faults.drainAfter===role)throw Error("drain response lost");
  },
  async thawRole(role,old,next,attemptId){
   trace.push("thaw:"+role);const s=state[role],g=s.gate,l=s.local.evidence;
   assert.deepEqual(old,{bootId:g.bootId,epochId:g.epochId,revision:g.revision});assert.equal(l.phase,"drain");assert.equal(l.intent_id,next.epochId);
   assert.equal(g.durablyDrained,true);assert.equal(next.bootId,g.bootId);
   Object.assign(g,{gateState:"admitting",epochId:next.epochId,revision:g.revision+1,durablyDrained:false,gateUpdatedAt:seen(),freezeAttemptId:null});
   if(faults.thawNoProof!==role)thaws[role]={schema:"vault-work-reopen/v1",role,attemptId,bootId:g.bootId,epochId:old.epochId,
    newBootId:next.bootId,newEpochId:next.epochId,frozenRevision:old.revision,openedRevision:g.revision,openedAt:seen()};
   if(faults.thawAfter===role)throw Error("thaw response lost");
  },
  async openLocal(role,body){
   trace.push("open:"+role);const s=state[role],g=s.gate,l=s.local.evidence;
   assert.equal(l.phase,"drain");assert.equal(body.intent_id,g.epochId);assert.equal(g.gateState,"admitting");
   Object.assign(l,{phase:"open",admission:"open",locally_drained:false});
   if(faults.openAfter===role)throw Error("open response lost");
  },
  async confirmOwnerWake(){return null;},
  async verifyRuntimeEpoch(role,boot,epoch){const s=state[role];return !faults.epoch&&s.gate.bootId===boot&&s.local.evidence.intent_id===epoch;},
  async claimPause(role,body){
   trace.push("claim:"+role);
   if(faults.claimLost)return {created:false,receipt:null};
   assert.equal(plan.value.phase,role===cryptoRole?"crypto-pause-claimed":"transport-pause-claimed");
   if(claims[role])return {created:false,receipt:clone(claims[role])};
   const x=body.identity,{initialRevision,initialLocalIntent,...pins}=x;
   const c={version:1,role,attemptId:body.attemptId,claimId:id(role===cryptoRole?8:9),...pins,gateRevision:body.gateRevision,demandRevision:body.demandRevision,claimedAt:seen()};
   if(faults.claimWrong)c.manifestDigest="sha256:"+hash(9);
   claims[role]=c;return {created:true,receipt:clone(c)};
  },
  async readPauseClaim(role){return clone(claims[role]??null);},
  async dispatchPause(role,c){
   trace.push("dispatch:"+role);assert.deepEqual(c,claims[role]);assert.ok(!deliveries[role]);deliveries[role]=true;
   for(const r of roles){assert.equal(state[r].gate.durablyDrained,true);if(state[r].local)assert.equal(state[r].local.evidence.locally_drained,true);}
   if(faults.pauseBefore===role)throw Error("provider unknown without pause");
   const s=state[role];Object.assign(s.provider,{state:"paused",activeInstances:0,instanceId:null,pausedAt:seen(),epochHash:hash(role===cryptoRole?7:8)});s.local=null;
   if(faults.pauseAfter===role)throw Error("provider response lost");
  },
  async observePause(role,c){
   trace.push("observe:"+role);const s=state[role];
   if(!deliveries[role]||s.provider.state!=="paused"||faults.noReceipt===role)return null;
   return {version:1,role,attemptId:c.attemptId,claimId:c.claimId,serviceId:c.serviceId,deploymentId:c.deploymentId,releaseHash:c.releaseHash,
    manifestDigest:c.manifestDigest,oldInstanceId:c.instanceId,oldEpochHash:c.providerEpochHash,bootId:c.bootId,epochId:c.epochId,gateRevision:c.gateRevision,demandRevision:c.demandRevision,
    pausedAt:s.provider.pausedAt,providerEpochHash:s.provider.epochHash,activeInstances:0,privateVerified:true,observedAt:seen()};
  },
 };
 const phase=()=>plan?.value.phase;
 const tick=()=>advanceVaultIdle(io);
 async function to(target,limit=30){for(let i=0;i<limit&&phase()!==target;i++){const r=await tick();assert.ok(r.state!=="held",JSON.stringify({r,phase:phase()}));}
  assert.equal(phase(),target);}
 function ownerDemand(){demand.activeOwnerDemand=true;demand.revision=hash(2);}
 return {io,state,claims,deliveries,freezes,thaws,trace,faults,demand,history,phase,tick,to,ownerDemand,setActive,clock:ms=>clock+=ms,plan:()=>clone(plan)};
}
test("default-off and old/ambiguous historical work never dispatches or freezes",async()=>{
 const f=fixture();f.io.enabled=false;assert.equal((await f.tick()).state,"disabled");assert.deepEqual(f.trace,[]);
 for(const [domain,value] of [["claims",{complete:true,unresolved:5,ambiguous:0}],["relay",{complete:true,unresolved:0,ambiguous:1}],["exports",{complete:false,unresolved:0,ambiguous:0}]]){
  const f=fixture();f.history.domains[domain]=value;assert.equal((await f.tick()).state,"held");assert.deepEqual(f.trace,[]);
 }
});
test("idle is not a timestamp-only decision: every role and all-boot lane must be zero",async()=>{
 for(const mutate of [f=>f.setActive(cryptoRole,"owner-outbound",1),f=>f.setActive(transportRole,"transport",1),
  f=>f.state[cryptoRole].local.evidence.active=1,f=>f.demand.activeOwnerDemand=true,
  f=>f.state[transportRole].gate.lastWorkActivityAt=at(),f=>f.state[cryptoRole].gate.epochId=id(9)]){
  const f=fixture();mutate(f);assert.ok(["waiting","held"].includes((await f.tick()).state));assert.deepEqual(f.trace,[]);
 }
});
test("crypto freeze/drain first, both drained before crypto pause, then exact transport pause",async()=>{
 const f=fixture();await f.to("paused");assert.equal((await f.tick()).state,"paused");
 const mutations=f.trace.filter(x=>/^(freeze|drain|claim|dispatch):/.test(x));
 assert.deepEqual(mutations,["freeze:"+cryptoRole,"drain:"+cryptoRole,"freeze:"+transportRole,"drain:"+transportRole,
  "claim:"+cryptoRole,"dispatch:"+cryptoRole,"claim:"+transportRole,"dispatch:"+transportRole]);
 for(const role of roles)assert.equal(f.state[role].provider.state,"paused");
 f.faults.noReceipt=transportRole;assert.equal((await f.tick()).state,"held");
 assert.equal(f.trace.filter(x=>x.startsWith("dispatch:")).length,2);
});
test("active work after first freeze waits; no other freeze or provider action",async()=>{
 const f=fixture();await f.to("crypto-frozen");f.setActive(cryptoRole,"owner-outbound",1);
 for(let i=0;i<3;i++)assert.equal((await f.tick()).state,"waiting");
 assert.ok(f.trace.every(x=>!x.startsWith("dispatch:")&&!x.includes("freeze:"+transportRole)));
 f.setActive(cryptoRole,"owner-outbound",0);await f.to("paused");
});
test("lost freeze or drain receipt only reconciles, never repeats",async()=>{
 const f=fixture();f.faults.freezeBefore=cryptoRole;await f.to("crypto-freeze-claimed");
 for(let i=0;i<2;i++)assert.equal((await f.tick()).state,"held");assert.equal(f.trace.filter(x=>x==="freeze:"+cryptoRole).length,1);
 const g=fixture();g.faults.freezeAfter=cryptoRole;g.faults.drainAfter=cryptoRole;await g.to("paused");
 assert.equal(g.trace.filter(x=>x==="freeze:"+cryptoRole).length,1);assert.equal(g.trace.filter(x=>x==="drain:"+cryptoRole).length,1);
});
test("provider response unknown without exact paused state never dispatches again or pauses transport",async()=>{
 const f=fixture();f.faults.pauseBefore=cryptoRole;await f.to("crypto-pause-claimed");
 for(let i=0;i<3;i++)assert.equal((await f.tick()).state,"held");
 assert.deepEqual(f.trace.filter(x=>x.startsWith("dispatch:")),["dispatch:"+cryptoRole]);
 f.ownerDemand();assert.equal((await f.tick()).state,"held");
 assert.deepEqual(f.trace.filter(x=>x.startsWith("open:")||x.startsWith("thaw:")),[]);
});
test("lost provider response with exact durable paused proof reconciles, transport once",async()=>{
 const f=fixture();f.faults.pauseAfter=cryptoRole;await f.to("paused");
 assert.deepEqual(f.trace.filter(x=>x.startsWith("dispatch:")),["dispatch:"+cryptoRole,"dispatch:"+transportRole]);
});
test("gate CAS failure, incomplete claim or role pin mismatch never dispatches",async()=>{
 let f=fixture();f.faults.cas=true;assert.equal((await f.tick()).state,"held");assert.ok(!f.trace.some(x=>x.startsWith("freeze:")));
 for(const fault of ["claimLost","claimWrong"]){
  f=fixture();await f.to("both-drained");f.faults[fault]=true;assert.equal((await f.tick()).state,"held");
  assert.equal(f.phase(),"crypto-pause-claimed");assert.ok(!f.trace.some(x=>x.startsWith("dispatch:")));
  assert.equal((await f.tick()).state,"held");assert.equal(f.trace.filter(x=>x.startsWith("claim:")).length,1);
 }
});
test("provider epoch/definition or historical evidence changes while drained prevent any pause",async()=>{
 for(const mutate of [f=>f.state[transportRole].provider.epochHash=hash(9),f=>f.history.domains.provenance.ambiguous=1]){
  const f=fixture();await f.to("both-drained");mutate(f);assert.ok(["held","waiting"].includes((await f.tick()).state));
  assert.ok(!f.trace.some(x=>x.startsWith("dispatch:")));
 }
});
test("new demand before provider claim restores transport then crypto via exact new epoch, no provider mutation",async()=>{
 const f=fixture();await f.to("both-drained");f.ownerDemand();await f.to("restored");
 assert.deepEqual(f.trace.filter(x=>/^(thaw|open):/.test(x)),["thaw:"+transportRole,"open:"+transportRole,"thaw:"+cryptoRole,"open:"+cryptoRole]);
 assert.ok(f.trace.every(x=>!x.startsWith("dispatch:")));
 for(const role of roles){assert.equal(f.state[role].gate.epochId,f.plan().value.attemptId);assert.equal(f.state[role].local.evidence.intent_id,f.plan().value.attemptId);}
});
test("freeze-only cancellation aligns exact local drain intent before gate thaw, unknown thaw never replays",async()=>{
 const f=fixture();await f.to("crypto-frozen");f.ownerDemand();f.faults.thawAfter=cryptoRole;await f.to("restored");
 assert.deepEqual(f.trace.filter(x=>/^(drain|thaw|open):/.test(x)),["drain:"+cryptoRole,"thaw:"+cryptoRole,"open:"+cryptoRole]);
 assert.ok(f.trace.every(x=>!x.startsWith("dispatch:")));
});
test("restoration unavailable without runtime epoch adoption or historical reconciliation",async()=>{
 const f=fixture();await f.to("crypto-drained");f.ownerDemand();f.io.restoreSameBootSupported=false;
 assert.equal((await f.tick()).state,"held");
 assert.ok(f.trace.every(x=>!x.startsWith("thaw:")&&!x.startsWith("open:")&&!x.startsWith("dispatch:")));
});
test("owner demand between role pauses stops transport dispatch and requires guarded wake",async()=>{
 const f=fixture();await f.to("crypto-paused");f.ownerDemand();assert.equal((await f.tick()).state,"owner-wake-required");
 assert.deepEqual(f.trace.filter(x=>x.startsWith("dispatch:")),["dispatch:"+cryptoRole]);
});
test("completed pause does not restart idle planning without independently adopted owner wake",async()=>{
 const f=fixture();await f.to("paused");f.ownerDemand();assert.equal((await f.tick()).state,"owner-wake-required");
 assert.equal(f.phase(),"paused");assert.equal(f.trace.filter(x=>x.startsWith("dispatch:")).length,2);
});

test("matching frozen revision alone is not ownership; missing or foreign immutable receipt holds",async()=>{
 for(const wrong of [false,true]){
  const f=fixture();f.faults.freezeNoProof=cryptoRole;await f.to("crypto-freeze-claimed");
  if(wrong){const g=f.state[cryptoRole].gate;f.freezes[cryptoRole]={schema:"vault-work-freeze/v1",role:cryptoRole,attemptId:id(7),
   bootId:g.bootId,epochId:g.epochId,fromRevision:2,frozenRevision:3,kind:"freeze",frozenAt:at()};}
  f.ownerDemand();assert.equal((await f.tick()).state,"held");
  assert.ok(f.trace.every(x=>!x.startsWith("drain:")&&!x.startsWith("thaw:")&&!x.startsWith("dispatch:")));
 }
});
test("matching thawed revision alone cannot reopen local role without exact receipt",async()=>{
 const f=fixture();await f.to("crypto-drained");f.ownerDemand();f.faults.thawNoProof=cryptoRole;
 await f.to("restore-crypto-thaw-claimed");assert.equal((await f.tick()).state,"held");
 assert.ok(!f.trace.some(x=>x.startsWith("open:")||x.startsWith("dispatch:")));
});
test("complete pair pause resets only on an exact independently accepted new owner wake",async()=>{
 const f=fixture();await f.to("paused");f.ownerDemand();
 const p=f.plan().value,observed={};
 for(const [i,role] of roles.entries()){
  const s=f.state[role],prior=p.identities[role],newBoot=id(i+7),newEpoch=id(i+5);
  s.provider={...s.provider,state:"healthy",activeInstances:1,pausedAt:null,instanceId:uuid(i+7),epochHash:hash(i+8)};
  s.gate={...s.gate,bootId:newBoot,epochId:newEpoch,gateState:"admitting",durablyDrained:false,revision:s.gate.revision+1,gateUpdatedAt:at(),freezeAttemptId:null};
  s.local={observedAt:at(),evidence:{schema:"vault-lifecycle/v1",service:role,boot_id:newBoot,intent_id:newEpoch,configured:true,admission:"open",
   active:0,phase:"open",locally_drained:false,provider_pause_safe:false,cross_service_ready:false}};
  observed[role]={serviceId:prior.serviceId,deploymentId:s.provider.deploymentId,instanceId:s.provider.instanceId,
   releaseHash:s.provider.releaseHash,manifestDigest:s.provider.manifestDigest,bootId:newBoot,epochId:newEpoch};
 }
 f.io.confirmOwnerWake=async()=>({version:1,attemptId:p.attemptId,requestId:id(6),state:"ready",observedAt:at(),roles:observed,noData:true,providerPauseSafe:false});
 assert.equal((await f.tick()).state,"restored");assert.equal(f.phase(),"restored");
 assert.equal(f.trace.filter(x=>x.startsWith("dispatch:")).length,2);
});

test("missing adapter or same-boot recovery capability cannot create a plan or freeze",async()=>{
 const f=fixture();delete f.io.confirmOwnerWake;assert.equal((await f.tick()).state,"held");assert.deepEqual(f.trace,[]);
 const g=fixture();g.io.restoreSameBootSupported=false;assert.equal((await g.tick()).state,"held");assert.deepEqual(g.trace,[]);
});

test("new owner demand reconciles only already-delivered pause, never starts another provider action",async()=>{
 const f=fixture();await f.to("crypto-pause-claimed");f.ownerDemand();assert.equal((await f.tick()).state,"owner-wake-required");assert.equal(f.phase(),"crypto-paused");assert.deepEqual(f.trace.filter(x=>x.startsWith("dispatch:")),["dispatch:"+cryptoRole]);
 const g=fixture();await g.to("transport-pause-claimed");g.ownerDemand();assert.equal((await g.tick()).state,"owner-wake-required");assert.equal(g.phase(),"paused");assert.deepEqual(g.trace.filter(x=>x.startsWith("dispatch:")),["dispatch:"+cryptoRole,"dispatch:"+transportRole]);
});
