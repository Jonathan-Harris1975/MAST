import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createVaultIdleIO,vaultIdleEnabled,vaultProviderEpochHash,vaultProviderEpochProjection} from "../src/vault-idle-io.js";
import {createVaultWakeIO} from "../src/vault-wake-io.js";
import {vaultWakeKeys,VAULT_WAKE_ROOT} from "../src/vault-wake-control.js";
const NOW=Date.parse("2026-12-30T12:10:00Z"),at=(offset=0)=>new Date(NOW+offset).toISOString();
const uuid=n=>String(n).repeat(8)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(12);
const hash=n=>String(n).repeat(64),id=n=>String(n).repeat(32),tag=n=>'"'+String(n).repeat(32)+'"',planTag='"'+hash(7)+'"';
const roles=["vault-crypto","vault-transport"],role=roles[0],attempt=id(4),wake=id(5);
const env={MAST_VAULT_IDLE_ENABLED:"true",MAST_VAULT_IDLE_RESTORE_VERIFIED:"true",MAST_VAULT_IMMUTABLE_WAKE_ENABLED:"true",
 MAST_VAULT_WAKE_ENABLED:"true",MAST_VAULT_PRIVATE_READINESS_VERIFIED:"true",MAST_SAGE_STATE_ENABLED:"true",MAST_SAGE_RUNTIME_ENABLED:"true",
 MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online",AIMS_PRIVATE_MESH:"true",AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",
 RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",R2_BUCKET_META_SYSTEM:"metasystem",MAST_KOYEB_VAULT_CRYPTO_ID:uuid(1),MAST_KOYEB_VAULT_TRANSPORT_ID:uuid(2),
 KOYEB_SERVICE_ID:uuid(8),KOYEB_INSTANCE_ID:uuid(9),KOYEB_TOKEN:"p".repeat(43),MAST_VAULT_CRYPTO_MANIFEST_DIGEST:"sha256:"+hash(1),
 MAST_VAULT_TRANSPORT_MANIFEST_DIGEST:"sha256:"+hash(2),MAST_VAULT_WORK_CONTROL_TOKEN:"w".repeat(43),MAST_VAULT_IDLE_CONTROL_TOKEN:"d".repeat(43),
 MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN:"c".repeat(43),MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN:"t".repeat(43),MAST_SAGE_RUNTIME_TOKEN:"m".repeat(43)};
const clone=structuredClone,resp=(body,extras={},status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store",...extras}});
const identity=(r)=>({serviceId:r===role?env.MAST_KOYEB_VAULT_CRYPTO_ID:env.MAST_KOYEB_VAULT_TRANSPORT_ID,
 deploymentId:r===role?uuid(3):uuid(4),instanceId:r===role?uuid(5):uuid(6),bootId:r===role?id(1):id(2)});
function fixture(){
 const trace=[],faults={},r2=new Map(),services={},proofs={},gates={},locals={},claims={},adoptions={},challenges=new Set();
 const req={version:1,service:"vault-pair",actor:"hive-owner",requestId:wake,requestedAt:at(-660000),expiresAt:at(-360000)};
 const ready={version:1,service:"vault-pair",actor:"hive-owner",requestId:wake,observedAt:at(-365000),state:"ready",reason:"vault-pair-ready",
  providerPauseSafe:false,transport:identity(roles[1]),crypto:identity(role),proof:{proofId:id(6),checkedAt:at(-366000)}};
 r2.set(vaultWakeKeys.active,{etag:tag(1),value:req});r2.set(vaultWakeKeys.request(wake),{etag:tag(2),value:clone(req)});
 r2.set(vaultWakeKeys.receipt(wake),{etag:tag(3),value:ready});
 const grant={version:1,scope:"all-vault-owner-grants-and-browser-relay",observedAt:at(),revision:hash(3),complete:true,
  active:0,unresolved:0,coverageSince:at(-700000),lastActivityAt:at(-400000)};
 const demand={version:1,observedAt:at(),revision:hash(4),activeOwnerDemand:false,unresolvedOwnerDemand:false,idleSince:at(-360000),complete:true};
 function evidenceHash(){return createHash("sha256").update(JSON.stringify({version:1,activeEtag:r2.get(vaultWakeKeys.active)?.etag??null,
  requestEtag:r2.get(vaultWakeKeys.request(wake))?.etag??null,receiptEtag:r2.get(vaultWakeKeys.receipt(wake))?.etag??null,grantRevision:grant.revision})).digest("hex");}
 const plan={attemptId:attempt,initialDemandRevision:demand.revision,phase:"crypto-pause-claimed",
  identities:Object.fromEntries(roles.map((r,i)=>[r,{...identity(r),initialRevision:2,epochId:id(i+3)}]))};
 for(const [i,r] of roles.entries()){
  const x=identity(r),service={id:x.serviceId,app_id:uuid(i+1),name:"hive-"+r,status:"HEALTHY",version:"fixture",
   updated_at:at(-500000).replace(".000Z",".123456Z"),latest_deployment_id:x.deploymentId,active_deployment_id:x.deploymentId,paused_at:null,
   state:{desired_deployment:{groups:[{name:"default",deployment_ids:[x.deploymentId]}]},auto_release:{groups:[]}}};
  services[r]=service;
  proofs[r]={version:1,role:r,serviceId:x.serviceId,deploymentId:x.deploymentId,instanceId:x.instanceId,releaseHash:hash(i+5),
   manifestDigest:r===role?env.MAST_VAULT_CRYPTO_MANIFEST_DIGEST:env.MAST_VAULT_TRANSPORT_MANIFEST_DIGEST,
   epochHash:vaultProviderEpochHash(service,r,x.serviceId),state:"healthy",privateVerified:true,activeInstances:1,pausedAt:null,observedAt:at()};
  gates[r]={schema:"vault-durable-work/v1",role:r,bootId:x.bootId,epochId:id(i+3),revision:2,gateState:"admitting",freezeAttemptId:null,active:0,
   lanes:r===role?{seal:0,"owner-inbound":0,"owner-outbound":0}:{transport:0},durablyDrained:false,provider_pause_safe:false,
   observedAt:at(),gateUpdatedAt:at(-500000),lastWorkActivityAt:null};
  locals[r]={schema:"vault-lifecycle/v1",service:r,boot_id:x.bootId,intent_id:gates[r].epochId,configured:true,admission:"open",active:0,
   phase:"open",locally_drained:false,provider_pause_safe:false,cross_service_ready:false};
 }
 const readBody=o=>o.body===undefined?null:JSON.parse(o.body);
 const stateFetch=async(url,o)=>{
  assert.equal(o.method,"GET");assert.equal(o.headers.get("authorization"),"Bearer "+env.MAST_SAGE_RUNTIME_TOKEN);
  const path=new URL(url).pathname.replace("/v1/egress/mast/runtime/state/","");
  let key;
  if(path==="vault-wake-active")key=vaultWakeKeys.active;
  else if(path==="vault-wake/"+wake+"/request")key=vaultWakeKeys.request(wake);
  else if(path==="vault-wake/"+wake+"/receipt")key=vaultWakeKeys.receipt(wake);
  else throw Error("unexpected state route");
  trace.push(["r2",key,"GET"]);
  if(faults.mailboxError)throw Error("unknown storage error");
  const r=r2.get(key);return r?resp(r.value,{etag:r.etag,"x-sage-state-result":"read"}):resp({},{"x-sage-state-result":"missing"},404);
 };
 const providerFetch=async(url,o)=>{trace.push(["provider",url,o.method]);assert.equal(o.method,"GET");assert.equal(o.headers.get("authorization"),"Bearer "+env.MAST_SAGE_RUNTIME_TOKEN);
  assert.equal(o.headers.get("x-sage-upstream-authorization"),"Bearer "+env.KOYEB_TOKEN);
  const u=new URL(url);assert.equal(u.origin,env.MAST_SAGE_EDGE_URL);assert.ok(u.pathname.startsWith("/v1/egress/mast/runtime/koyeb/"));
  const serviceId=u.searchParams.get("service_id")||u.pathname.split("/").at(-1);
  if(serviceId===env.KOYEB_SERVICE_ID)return resp({offset:0,count:1,instances:[{id:env.KOYEB_INSTANCE_ID,service_id:serviceId,status:"HEALTHY"}]});
  const r=roles.find(r=>identity(r).serviceId===serviceId);assert.ok(r);const s=services[r];
  if(u.pathname.endsWith("/v1/instances")){const rows=s.status==="PAUSED"?[]:[{id:identity(r).instanceId,service_id:serviceId,app_id:s.app_id,status:"HEALTHY"}];
   return resp({count:rows.length,offset:0,instances:rows});}
  if(faults.drift){s.version="fixture-"+(++faults.drift);}
  return resp({service:s});
 };
 const privateFetch=async(url,o)=>{trace.push(["local",url,o.method,readBody(o)]);
  const r=roles.find(r=>url.startsWith("http://hive-"+r+".hive-vault.internal:8000/admin/lifecycle"));assert.ok(r);
  assert.equal(o.headers.authorization,"Bearer "+(r===role?env.MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN:env.MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN));
  if(url.includes("/boot-custody-proof/")){
   assert.equal(o.method,"GET");return resp({version:1,role:r,requestId:url.split("/").at(-1),bootId:locals[r].boot_id,localIntentId:locals[r].intent_id,phase:locals[r].phase,
    admission:locals[r].admission,configured:true,active:locals[r].active,observedAt:at(),proof:hash(6),...faults.signedOverride});
  }
  if(o.method==="POST"){const v=readBody(o);assert.deepEqual(Object.keys(v),["boot_id","intent_id"]);locals[r].intent_id=v.intent_id;}
  return resp(locals[r]);};
 const custodyFetch=async(url,o)=>{trace.push(["custody",url,o.method,readBody(o)]);
  assert.equal(o.headers.authorization,"Bearer "+env.MAST_VAULT_WORK_CONTROL_TOKEN);const r=roles.find(r=>url.includes("/"+r+"/"));assert.ok(r);
  return resp(gates[r]);};
 let planMissing=false,observeMissing=false;
 const idleFetch=async(url,o)=>{trace.push(["idle",url,o.method,readBody(o),o.headers]);
  assert.equal(o.headers.authorization,"Bearer "+env.MAST_VAULT_IDLE_CONTROL_TOKEN);assert.equal(o.headers["x-sage-upstream-authorization"],undefined);
  const p=new URL(url).pathname.replace("/v1/control/vault-idle","");
  if(p==="/owner-grants")return resp(grant);
  if(p==="/demand"){
   if(faults.changeMailbox)r2.get(vaultWakeKeys.active).etag=tag(9);
   return resp({...demand,demandEvidenceHash:faults.badDemandHash?hash(9):evidenceHash()});
  }
  if(p==="/plan"){
   if(faults.unknown404)return resp({},{},404);
   if(o.method==="GET"&&planMissing)return resp({},{"x-sage-state-result":"missing"},404);
   if(o.method==="GET")return resp(plan,{etag:planTag,"x-sage-state-result":"read"});
   if(o.method==="PUT"){assert.ok(o.headers["if-match"]||o.headers["if-none-match"]);return resp({},{"x-sage-state-result":"written",etag:planTag});}
  }
  const r=roles.find(r=>p.includes("/roles/"+r+"/"));
  if(p.includes("/drain-proof/")){
   assert.equal(o.method,"POST");const signed=readBody(o),g=gates[r];
   const canonical=JSON.stringify(Object.fromEntries(Object.entries(signed).sort(([a],[b])=>a.localeCompare(b))));
   return resp({version:1,role:r,attemptId:attempt,bootId:signed.bootId,epochId:g.epochId,gateRevision:g.revision,
    observedAt:signed.observedAt,proofHash:faults.badDrainReceipt?hash(7):createHash("sha256").update(canonical).digest("hex")});
  }
  if(p.includes("/adopt/")){
   if(p.endsWith("/challenge")){
    const issued=!challenges.has(r);challenges.add(r);return resp({version:1,role:r,requestId:wake,nonce:id(8),observedAt:at(),issued});
   }
   if(o.method==="GET")return adoptions[r]?resp(adoptions[r]):resp({},{"x-sage-state-result":"missing"},404);
   assert.equal(o.method,"POST");assert.equal(readBody(o).requestId,id(8));
   if(faults.adoptLostBefore)throw Error("lost before adoption");
   const g=gates[r];g.bootId=locals[r].boot_id;g.epochId=id(9);g.revision++;g.gateState="admitting";g.freezeAttemptId=null;
   adoptions[r]={version:1,role:r,requestId:wake,bootId:g.bootId,epochId:g.epochId,gateRevision:g.revision,
    releaseHash:proofs[r].releaseHash,manifestDigest:proofs[r].manifestDigest,providerEpochHash:proofs[r].epochHash,adoptedAt:at()};
   if(faults.adoptLostAfter)throw Error("lost after adoption");
   return resp(adoptions[r]);
  }
  if(p.endsWith("/provider"))return resp(proofs[r]);
  if(p.endsWith("/dispatch")){
   if(o.method==="POST")return resp({ok:true});
   return faults.noDelivery?resp({},{"x-sage-state-result":"missing"},404):resp({version:1,role:r,attemptId:attempt,claimId:id(7),demandRevision:demand.revision,deliveredAt:at()});
  }
  if(p.endsWith("/observe")){
   if(o.method==="GET"&&observeMissing){observeMissing=false;return resp({},{"x-sage-state-result":"missing"},404);}
   return resp({version:1,role:r,claimId:id(7)});
  }
  if(p.includes("/claims/")){
   if(o.method==="POST"){
    const b=readBody(o);assert.deepEqual(b,{attemptId:attempt,demandRevision:demand.revision,planEtag:planTag,role:r,version:1});
    claims[r]={version:1,role:r,attemptId:attempt,claimId:id(7),demandRevision:demand.revision,claimedAt:at()};return resp({created:true,receipt:claims[r]});
   }
   return claims[r]?resp(claims[r]):resp({},{"x-sage-state-result":"missing"},404);
  }
  if(p.startsWith("/owner-wake-permit/")){
   assert.equal(o.method,"GET");assert.equal(p,"/owner-wake-permit/"+wake);
   return faults.permitUnavailable?resp({},{"x-sage-state-result":"missing"},503):resp({version:1,requestId:wake,observedAt:at(),planEtag:planMissing?null:planTag,demandRevision:demand.revision,allowed:true,disposition:faults.disposition??"stable-open",newBootAdoptionVerified:faults.adopted===true,...faults.permitOverride});
  }
  if(p.startsWith("/owner-wake/"))return resp({},{"x-sage-state-result":"missing"},404);
  if(p==="/history")return resp({complete:true});
  throw Error("unexpected route "+p);
 };
 const args={env,stateFetch,bucket:"metasystem",stateKey:VAULT_WAKE_ROOT,providerFetch,privateFetch,custodyFetch,idleFetch,now:()=>NOW};
 return {args,io:createVaultIdleIO(args),trace,faults,r2,req,ready,grant,demand,plan,proofs,services,gates,locals,claims,
  missingPlan:()=>planMissing=true,missingObserve:()=>observeMissing=true};
}
test("disabled adapter makes no call; selected mode requires independently scoped existing identities",()=>{
 const f=fixture(),off=createVaultIdleIO({...f.args,env:{}});assert.equal(vaultIdleEnabled({}),false);assert.deepEqual(off,{enabled:false});
 for(const overrides of [{MAST_VAULT_IDLE_CONTROL_TOKEN:""},{MAST_VAULT_IDLE_CONTROL_TOKEN:env.MAST_VAULT_WORK_CONTROL_TOKEN},
  {MAST_VAULT_IDLE_RESTORE_VERIFIED:"false"},{MAST_VAULT_CRYPTO_MANIFEST_DIGEST:env.MAST_VAULT_TRANSPORT_MANIFEST_DIGEST}]){
  assert.throws(()=>createVaultIdleIO({...f.args,env:{...env,...overrides}}),/vault-idle-/);
 }assert.deepEqual(f.trace,[]);
});
test("exact historical ready owner pointer + grant coverage + shared D1 demand revision, stable double read",async()=>{
 const f=fixture(),d=await f.io.readDemand();assert.equal(d.revision,f.demand.revision);assert.equal(d.activeOwnerDemand,false);
 assert.equal(d.idleSince,f.req.expiresAt);assert.equal(d.unresolvedOwnerDemand,false);assert.equal(Object.hasOwn(d,"demandEvidenceHash"),false);
 assert.equal(f.trace.filter(x=>x[0]==="r2").length,6);
});
test("expiry or no R2 pointer is not proof of idle; exact demand hash and grant consistency required",async()=>{
 for(const mutate of [f=>f.faults.badDemandHash=true,f=>f.faults.changeMailbox=true,f=>f.grant.active=1,f=>f.grant.unresolved=1,
  f=>f.r2.delete(vaultWakeKeys.receipt(wake)),f=>f.grant.complete=false,f=>f.demand.idleSince=at(-500000),f=>f.faults.mailboxError=true]){
  const f=fixture();mutate(f);await assert.rejects(f.io.readDemand(),/vault-|unknown storage/);
 }
 const active=fixture();const req={...active.req,requestedAt:at(-1000),expiresAt:at(299000)};
 active.r2.get(vaultWakeKeys.active).value=req;active.r2.get(vaultWakeKeys.request(wake)).value=req;
 active.r2.delete(vaultWakeKeys.receipt(wake));await assert.rejects(active.io.readDemand(),/vault-owner-demand-evidence-conflict/);
 const none=fixture();none.r2.clear();none.grant.complete=false;await assert.rejects(none.io.readDemand(),/vault-owner-grants-unverified/);
});
test("fixed idle plan CAS exact ETag and explicit missing only, no direct R2 writes",async()=>{
 const f=fixture(),p=await f.io.readPlan();assert.equal(p.etag,planTag);assert.deepEqual(p.value,f.plan);
 assert.deepEqual(await f.io.writePlan(f.plan,{IfMatch:planTag}),{etag:planTag});
 await assert.rejects(f.io.writePlan(f.plan,{}),/condition-invalid/);
 f.missingPlan();assert.equal(await f.io.readPlan(),null);f.faults.unknown404=true;await assert.rejects(f.io.readPlan(),/plan-read-unverified/);
 assert.ok(f.trace.filter(x=>x[0]==="idle").every(x=>x[1].endsWith("/plan")));
});
test("raw scoped service epoch and exact SAGE role proof align; definition/digest drift fails",async()=>{
 const f=fixture(),snapshot=await f.io.snapshot(role);assert.equal(snapshot.provider.epochHash,f.proofs[role].epochHash);
 assert.equal(snapshot.local.evidence.boot_id,identity(role).bootId);
 const projection=vaultProviderEpochProjection(f.services[role],role,identity(role).serviceId);
 assert.equal(projection.updatedAt,f.services[role].updated_at);assert.deepEqual(projection.autoReleaseGroups,[]);
 for(const mutate of [f=>f.proofs[role].manifestDigest="sha256:"+hash(9),f=>f.faults.drift=1,f=>f.services[role].state.desired_deployment.groups[0].deployment_ids=[uuid(9)],
  f=>f.proofs[role].privateVerified=false,f=>f.services[role].active_deployment_id=false]){
  const x=fixture();mutate(x);await assert.rejects(x.io.snapshot(role),/vault-idle-provider-/);
 }
});
test("exact dedicated custody freeze/thaw and fixed private local drain/open, no provider power",async()=>{
 const f=fixture(),g=f.gates[role],expected={bootId:g.bootId,epochId:g.epochId,revision:g.revision};
 await f.io.freezeRole(role,expected,attempt);await f.io.drainLocal(role,{boot_id:g.bootId,intent_id:attempt});
 await f.io.thawRole(role,expected,{bootId:g.bootId,epochId:attempt},attempt);await f.io.openLocal(role,{boot_id:g.bootId,intent_id:attempt});
 const ctl=f.trace.filter(x=>x[0]==="custody");
 assert.deepEqual(ctl[0][3],{attemptId:attempt,bootId:g.bootId,epochId:g.epochId,revision:g.revision,service:role,version:1});
 assert.deepEqual(ctl[1][3],{attemptId:attempt,bootId:g.bootId,epochId:g.epochId,newBootId:g.bootId,newEpochId:attempt,revision:g.revision,service:role,version:1});
 await assert.rejects(f.io.freezeRole("hive",expected,attempt),/role-invalid/);
 assert.ok(f.trace.filter(x=>x[0]==="provider").every(x=>x[2]==="GET"));
});
function readyDrain(f){for(const r of roles){Object.assign(f.gates[r],{revision:3,gateState:"frozen",freezeAttemptId:attempt,durablyDrained:true});
 Object.assign(f.locals[r],{phase:"drain",admission:"closed",intent_id:attempt,locally_drained:true});}return f;}
test("pause claim and dispatch are dedicated metadata-only routes; changed common demand prevents dispatch",async()=>{
 const f=readyDrain(fixture()),data={attemptId:attempt,identity:f.plan.identities[role],gateRevision:3,demandRevision:f.demand.revision};
 const c=await f.io.claimPause(role,data);assert.equal(c.created,true);
 assert.equal((await f.io.dispatchPause(role,c.receipt)).ok,true);
 f.demand.revision=hash(8);await assert.rejects(f.io.dispatchPause(role,c.receipt),/dispatch-evidence-changed/);
 const posts=f.trace.filter(x=>x[0]==="idle"&&x[2]==="POST"&&x[1].includes("/claims/"));assert.equal(posts.length,2);
 assert.deepEqual(posts[1][3],{claimId:c.receipt.claimId});
 for(const row of posts)assert.ok(!JSON.stringify(row).includes(env.KOYEB_TOKEN));
});
test("pause observation requires immutable delivery and uses only metadata reconciling explicit missing",async()=>{
 const f=readyDrain(fixture()),data={attemptId:attempt,identity:f.plan.identities[role],gateRevision:3,demandRevision:f.demand.revision};
 const c=await f.io.claimPause(role,data);f.faults.noDelivery=true;
 await assert.rejects(f.io.observePause(role,c.receipt),/delivery-unverified/);
 f.faults.noDelivery=false;f.missingObserve();await f.io.observePause(role,c.receipt);await f.io.observePause(role,c.receipt);
 const calls=f.trace.filter(x=>x[0]==="idle"&&x[1].endsWith("/observe"));
 assert.deepEqual(calls.map(x=>x[2]),["GET","POST","GET"]);assert.ok(f.trace.filter(x=>x[0]==="provider").every(x=>x[2]==="GET"));
 assert.equal(await f.io.confirmOwnerWake(attempt),null);
});

function activeOwner(f){const req={...f.req,requestedAt:at(-1000),expiresAt:at(299000)};f.r2.get(vaultWakeKeys.active).value=req;f.r2.get(vaultWakeKeys.request(wake)).value=req;f.r2.delete(vaultWakeKeys.receipt(wake));f.demand.activeOwnerDemand=true;f.demand.unresolvedOwnerDemand=true;return req;}
test("owner wake permit cannot bypass in-flight drain, unknown receipt, or unadopted new boot",async()=>{
 const f=fixture(),req=activeOwner(f);assert.equal(await f.io.authorizeWake(req,"start"),false);
 f.plan.phase="paused";f.faults.disposition="pair-paused";assert.equal(await f.io.authorizeWake(req,"resume"),true);
 assert.equal(await f.io.authorizeWake(req,"open"),false);assert.equal(await f.io.authorizeWake(req,"ready"),false);
 f.faults.adopted=true;f.faults.disposition="adopted-new-boot";assert.equal(await f.io.authorizeWake(req,"open"),true);
 f.faults.permitOverride={demandRevision:hash(9)};assert.equal(await f.io.authorizeWake(req,"resume"),false);
 f.faults.permitOverride=null;f.faults.permitUnavailable=true;await assert.rejects(f.io.authorizeWake(req,"resume"),/record-unverified/);
 const x=fixture(),r=activeOwner(x);x.missingPlan();assert.equal(await x.io.authorizeWake(r,"start"),true);assert.equal(await x.io.authorizeWake(r,"ready"),false);x.faults.adopted=true;assert.equal(await x.io.authorizeWake(r,"ready"),true);
});

test("actual wake adapter refuses selected idle without permit and fences all mutation entry points",async()=>{
 const f=fixture(),req=activeOwner(f),trace=[];const args={env,bucket:"metasystem",stateKey:VAULT_WAKE_ROOT,now:()=>NOW,
 client:{send:async command=>{if(command.input.Body!==undefined){trace.push("storage-write");throw Error("unexpected write");}const row=f.r2.get(command.input.Key);if(!row)throw Object.assign(Error("missing"),{name:"NoSuchKey"});return {ETag:row.etag,Body:{transformToString:async()=>JSON.stringify(row.value)}};}},
 providerFetch:async(_url,o)=>{assert.equal(o.method,"GET");return resp({offset:0,count:1,instances:[{id:env.KOYEB_INSTANCE_ID,service_id:env.KOYEB_SERVICE_ID,status:"HEALTHY"}]});},
 roleFetch:async()=>{trace.push("role-provider");throw Error("unexpected role");},privateFetch:async()=>{trace.push("private");throw Error("unexpected private");}};
 assert.throws(()=>createVaultWakeIO(args),/permit-unconfigured/);
 const observed=[];const io=createVaultWakeIO({...args,adoptBoot:async()=>{throw Error("unexpected adoption")},verifyAdoptedBoot:async()=>false,
  authorizeMutation:async(_req,action)=>{observed.push(action);return false;}});
 assert.deepEqual(await io.readRequest(),req);
 await assert.rejects(io.writeIntent(role,{},{}),/permit-held/);
 await assert.rejects(io.resume(role,req),/permit-held/);
 await assert.rejects(io.provePair(req,{transport:identity(roles[1]),crypto:identity(role)}),/permit-held/);
 await assert.rejects(io.open(role,{boot_id:id(1),intent_id:id(3)}),/permit-held/);
 await assert.rejects(io.recordServiceReceipt(role,req,identity(role),"open"),/permit-held/);
 assert.deepEqual(observed,["intent","resume","pair-proof","open","open-service-receipt"]);assert.deepEqual(trace,[]);
});

function cold(f){f.locals[role].phase="boot_closed";f.locals[role].admission="closed";f.locals[role].intent_id=null;return activeOwner(f);}
test("role-signed no-data boot adoption uses one-use challenge and exact independent provider/gate receipt",async()=>{
 const f=fixture(),req=cold(f);const adopted=await f.io.adoptBoot(role,req,identity(role),f.locals[role]);assert.deepEqual(adopted,{epochId:id(9)});
 assert.equal(await f.io.verifyAdoptedBoot(role,identity(role),id(9)),true);assert.equal(await f.io.verifyAdoptedBoot(role,identity(role),id(7)),false);
 await f.io.adoptBoot(role,req,identity(role),f.locals[role]);assert.equal(f.trace.filter(x=>x[0]==="idle"&&x[2]==="POST").length,1);
 const bad=fixture(),badReq=cold(bad);bad.faults.signedOverride={requestId:id(7)};await assert.rejects(bad.io.adoptBoot(role,badReq,identity(role),bad.locals[role]),/signed-boot-unverified/);
 assert.equal(bad.trace.filter(x=>x[0]==="idle"&&x[2]==="POST").length,0);
});
test("uncertain adoption never repeats POST, only exact receipt reconciliation",async()=>{
 const f=fixture(),req=cold(f);f.faults.adoptLostAfter=true;await assert.rejects(f.io.adoptBoot(role,req,identity(role),f.locals[role]),/lost after/);
 assert.deepEqual(await f.io.adoptBoot(role,req,identity(role),f.locals[role]),{epochId:id(9)});
 const g=fixture(),other=cold(g);g.faults.adoptLostBefore=true;await assert.rejects(g.io.adoptBoot(role,other,identity(role),g.locals[role]),/lost before/);
 await assert.rejects(g.io.adoptBoot(role,other,identity(role),g.locals[role]),/challenge-held/);
 for(const x of [f,g])assert.equal(x.trace.filter(y=>y[0]==="idle"&&y[2]==="POST").length,1);
});

test("both role signed drain proofs precede crypto claim and dispatch; bad immutable evidence cannot dispatch",async()=>{
 const f=readyDrain(fixture()),data={attemptId:attempt,identity:f.plan.identities[role],gateRevision:3,demandRevision:f.demand.revision};
 const c=await f.io.claimPause(role,data),before=f.trace.filter(x=>x[0]==="idle"&&x[2]==="POST");
 assert.equal(before.filter(x=>x[1].includes("/drain-proof/")).length,2);assert.ok(before.at(-1)[1].includes("/claims/"));
 f.faults.badDrainReceipt=true;await assert.rejects(f.io.dispatchPause(role,c.receipt),/drain-proof-receipt-unverified/);
 assert.ok(!f.trace.some(x=>x[0]==="idle"&&x[1].endsWith("/dispatch")&&x[2]==="POST"));
 const g=readyDrain(fixture());g.faults.signedOverride={phase:"boot_closed"};
 await assert.rejects(g.io.claimPause(role,data),/signed-drain-proof-unverified/);
 assert.ok(!g.trace.some(x=>x[0]==="idle"&&x[1].includes("/claims/")&&x[2]==="POST"));
});
