// Source-only, bounded owner-requested Vault pair wake. No pause, no payload,
// no broad provider operation. Global intent survives per-attempt expiry.
import { verifiedHiveProvider } from "./hive-wake-control.js";
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{32}$/;
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/;
const REASONS=new Set(["vault-provider-starting","vault-provider-blocked","vault-provider-unverified","vault-prior-resume-held",
  "vault-attempt-expired","vault-provider-epoch-changed","vault-resume-unverified","vault-private-local-unverified",
  "vault-identity-unverified","vault-private-pair-proof-unverified","vault-private-identity-changed","vault-admission-open-unverified",
  "vault-admission-readback-unverified","vault-proof-expired","vault-pair-ready","vault-controller-unverified"]);
const date=v=>typeof v==="string"&&ISO.test(v)?Date.parse(v):NaN;
const exact=(v,k)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join(",")===k.slice().sort().join(",");
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export const VAULT_WAKE_ROOT="state/mast/scheduler-state.json";
const BASE=VAULT_WAKE_ROOT+"/vault-wake-v1";
export const VAULT_ROLES=["vault-transport","vault-crypto"];
export const vaultWakeKeys={
  active:VAULT_WAKE_ROOT+"/vault-wake-active-v1.json",
  request:id=>{if(!HEX.test(id||""))throw Error("vault-attempt-invalid");return BASE+"/"+id+"/request.json";},
  receipt:id=>{if(!HEX.test(id||""))throw Error("vault-attempt-invalid");return BASE+"/"+id+"/receipt.json";},
  serviceReceipt:(id,role)=>{if(!HEX.test(id||"")||!VAULT_ROLES.includes(role))throw Error("vault-service-receipt-invalid");return BASE+"/"+id+"/receipt-"+role+".json";},
  intent:role=>{if(!VAULT_ROLES.includes(role))throw Error("vault-role-invalid");return BASE+"/intent-"+role+".json";},
};
export function validVaultWakeRequest(value,now=Date.now()){
  if(!exact(value,["version","service","actor","requestId","requestedAt","expiresAt"])||
    value.version!==1||value.service!=="vault-pair"||value.actor!=="hive-owner"||!HEX.test(value.requestId))return false;
  const start=date(value.requestedAt),end=date(value.expiresAt);
  return Number.isFinite(start)&&Number.isFinite(end)&&start<=now+5000&&end>now&&start<end&&end-start<=300000;
}
function validIntent(v,role,id){
  return exact(v,["version","service","serviceId","requestId","deploymentId","pausedAt","claimedAt","phase"])&&
    v.version===1&&v.service===role&&v.serviceId===id&&UUID.test(id)&&HEX.test(v.requestId)&&UUID.test(v.deploymentId)&&
    Number.isFinite(date(v.pausedAt))&&Number.isFinite(date(v.claimedAt))&&["resume_claimed","resume_observed"].includes(v.phase);
}
function providerObserved(reply,role,id){
  if(reply?.service?.name!=="hive-"+role)return {state:"blocked",reason:"vault-identity-mismatch"};
  const observed=verifiedHiveProvider(reply.service,reply.instances,id);
  return observed.state==="healthy"?{
    state:"healthy",identity:{serviceId:id,deploymentId:reply.service.active_deployment_id,instanceId:reply.instances.instances[0].id},
  }:observed;
}
function condition(record){return record?{IfMatch:record.etag}:{IfNoneMatch:"*"};}
function validIdentity(v){
  return exact(v,["serviceId","deploymentId","instanceId","bootId"])&&UUID.test(v.serviceId)&&
    UUID.test(v.deploymentId)&&UUID.test(v.instanceId)&&HEX.test(v.bootId);
}
function localRecord(v,role){
  if(!exact(v,["schema","service","boot_id","intent_id","configured","admission","active","phase","locally_drained",
    "provider_pause_safe","cross_service_ready"])||v.schema!=="vault-lifecycle/v1"||v.service!==role||
    !HEX.test(v.boot_id)||!(v.intent_id===null||HEX.test(v.intent_id))||v.configured!==true||
    !Number.isInteger(v.active)||v.active<0||v.provider_pause_safe!==false||v.cross_service_ready!==false)return null;
  if(v.phase==="boot_closed"&&v.admission==="closed"&&v.intent_id===null&&v.active===0&&v.locally_drained===false)return v;
  if(v.phase==="open"&&v.admission==="open"&&HEX.test(v.intent_id)&&v.locally_drained===false)return v;
  // A draining boot cannot be reopened by an unrelated prepare attempt.
  return null;
}
function pairProof(v,request,transport,crypto,now){
  if(!exact(v,["schema","requestId","transportBootId","cryptoBootId","proofId","checkedAt",
    "authenticated","noData"])||v.schema!=="vault-private-readiness/v1"||v.requestId!==request.requestId||
    v.transportBootId!==transport.bootId||v.cryptoBootId!==crypto.bootId||!HEX.test(v.proofId)||
    v.authenticated!==true||v.noData!==true)return null;
  const t=date(v.checkedAt);
  return Number.isFinite(t)&&t<=now+5000&&t>=now-60000?{proofId:v.proofId,checkedAt:v.checkedAt}:null;
}
function transportProof(v,request,identities,proof,now){
  if(!exact(v,["schema","requestId","transportBootId","cryptoBootId","proofId","checkedAt","authenticated","noData"])||
    v.schema!=="vault-private-readiness-transport/v1"||v.requestId!==request.requestId||
    v.transportBootId!==identities.transport.bootId||v.cryptoBootId!==identities.crypto.bootId||
    v.proofId!==proof.proofId||v.checkedAt!==proof.checkedAt||v.authenticated!==true||v.noData!==true)return false;
  const checked=date(v.checkedAt);
  return Number.isFinite(checked)&&checked<=now+5000&&checked>=now-60000;
}
export function validVaultWakeReceipt(v,request,now=Date.now()){
  if(!exact(v,["version","service","actor","requestId","observedAt","state","reason","providerPauseSafe","transport","crypto","proof"])||
    v.version!==1||v.service!=="vault-pair"||v.actor!=="hive-owner"||v.requestId!==request.requestId||
    !["starting","ready","blocked","unknown"].includes(v.state)||!REASONS.has(v.reason)||
    v.providerPauseSafe!==false||!Number.isFinite(date(v.observedAt))||date(v.observedAt)>now+5000||
    ![v.transport,v.crypto].every(x=>x===null||validIdentity(x)))return false;
  if(v.state!=="ready")return v.proof===null;
  return validIdentity(v.transport)&&validIdentity(v.crypto)&&v.transport.serviceId!==v.crypto.serviceId&&
    v.reason==="vault-pair-ready"&&exact(v.proof,["proofId","checkedAt"])&&HEX.test(v.proof.proofId)&&
    Number.isFinite(date(v.proof.checkedAt))&&date(v.proof.checkedAt)<=now+5000&&date(v.proof.checkedAt)>=now-60000&&
    date(v.observedAt)>=now-60000;
}
function stateFor(observed){
  if(observed.state==="starting")return {state:"starting",reason:"vault-provider-starting"};
  if(observed.state==="blocked")return {state:"blocked",reason:"vault-provider-blocked"};
  return {state:"unknown",reason:"vault-provider-unverified"};
}
async function advanceService(role,request,io,prerequisite=async()=>true){
  const id=io.serviceIds[role],now=()=>io.now?.()??Date.now();
  await io.assertCurrent(request);await io.assertOwner();
  const prior=await io.readIntent(role);
  if(prior&&(!prior.etag||!validIntent(prior.value,role,id)))throw Error("vault-intent-unverified");
  if(io.immutableRelease===true&&typeof io.verifyRelease!=="function")return {state:"unknown",reason:"vault-provider-unverified"};
  const releaseVerified=async(identity,claim=null)=>{
    if(io.immutableRelease!==true)return claim===null||claim.deploymentId===identity.deploymentId;
    if(claim&&claim.requestId!==request.requestId)return false;
    return await io.verifyRelease(role,request,identity,claim)===true;
  };
  let state=providerObserved(await io.provider(role),role,id);
  if(state.state==="healthy"){
    if(prior?.value.phase==="resume_claimed"){
      if(!await releaseVerified(state.identity,prior.value))return {state:"unknown",reason:"vault-provider-epoch-changed"};
      await io.writeIntent(role,{...prior.value,phase:"resume_observed"},condition(prior));
    }else if(!await releaseVerified(state.identity))return {state:"unknown",reason:"vault-provider-unverified"};
  }else{
    if(state.state!=="paused")return stateFor(state);
    if(prior&&(prior.value.phase==="resume_claimed"||
      prior.value.deploymentId===state.deploymentId&&prior.value.pausedAt===state.pausedAt))
      return {state:"unknown",reason:"vault-prior-resume-held"};
    await io.assertCurrent(request);await io.assertOwner();
    if(!await prerequisite())return {state:"blocked",reason:"vault-private-identity-changed"};
    if(!validVaultWakeRequest(request,now()))return {state:"blocked",reason:"vault-attempt-expired"};
    const intent={version:1,service:role,serviceId:id,requestId:request.requestId,deploymentId:state.deploymentId,
      pausedAt:state.pausedAt,claimedAt:new Date(now()).toISOString(),phase:"resume_claimed"};
    await io.writeIntent(role,intent,condition(prior));
    await io.assertCurrent(request);await io.assertOwner();
    const check=providerObserved(await io.provider(role),role,id);
    if(check.state!=="paused"||check.deploymentId!==intent.deploymentId||check.pausedAt!==intent.pausedAt||
      !validVaultWakeRequest(request,now()))return {state:"unknown",reason:"vault-provider-epoch-changed"};
    await io.assertCurrent(request);
    if(!await prerequisite())return {state:"blocked",reason:"vault-private-identity-changed"};
    try{if(await io.resume(role,request)!==true)return {state:"unknown",reason:"vault-resume-unverified"};}
    catch{return {state:"unknown",reason:"vault-resume-unverified"};}
    // Provider acceptance alone is not even proof of starting.
    state=providerObserved(await io.provider(role),role,id);
    if(state.state!=="healthy")return stateFor(state);
    const latest=await io.readIntent(role);
    if(!latest?.etag||!validIntent(latest.value,role,id)||!same(latest.value,intent))throw Error("vault-intent-changed");
    if(!await releaseVerified(state.identity,intent))return {state:"unknown",reason:"vault-provider-epoch-changed"};
    await io.writeIntent(role,{...intent,phase:"resume_observed"},condition(latest));
  }
  const local=localRecord(await io.local(role),role);
  if(!local)return {state:"blocked",reason:"vault-private-local-unverified"};
  const identity={...state.identity,bootId:local.boot_id};
  await io.recordServiceReceipt(role,request,identity,local.admission==="open"?"open":"configured");
  return {state:"healthy",identity,local};
}

export async function advanceVaultWake(request,io){
  const now=()=>io.now?.()??Date.now();
  const empty={transport:null,crypto:null,proof:null};
  const out=(state,reason,fields={})=>({version:1,service:"vault-pair",actor:"hive-owner",requestId:request?.requestId,
    observedAt:new Date(now()).toISOString(),state,reason,providerPauseSafe:false,...empty,...fields});
  if(!validVaultWakeRequest(request,now()))return out("blocked","vault-attempt-expired");
  if(!UUID.test(io.serviceIds?.["vault-transport"]||"")||!UUID.test(io.serviceIds?.["vault-crypto"]||"")||
    io.serviceIds["vault-transport"]===io.serviceIds["vault-crypto"])return out("blocked","vault-identity-unverified");
  await io.assertCurrent(request);await io.assertOwner();
  // Transport must be provider-healthy AND privately authenticated locally before
  // crypto is even considered. No arbitrary service keys are admitted.
  const transport=await advanceService("vault-transport",request,io);
  if(transport.state!=="healthy")return out(transport.state,transport.reason);
  const transportCurrent=async()=>{
    const current=providerObserved(await io.provider("vault-transport"),"vault-transport",io.serviceIds["vault-transport"]);
    const local=localRecord(await io.local("vault-transport"),"vault-transport");
    return current.state==="healthy"&&!!local&&same({...current.identity,bootId:local.boot_id},transport.identity);
  };
  const crypto=await advanceService("vault-crypto",request,io,transportCurrent);
  const identities={transport:transport.identity,crypto:crypto.identity??null};
  if(crypto.state!=="healthy")return out(crypto.state,crypto.reason,identities);
  await io.assertCurrent(request);
  const proof=pairProof(await io.provePair(request,identities),request,identities.transport,identities.crypto,now());
  if(!proof||!transportProof(await io.verifyTransportProof(request,identities,proof),request,identities,proof,now()))
    return out("blocked","vault-private-pair-proof-unverified",identities);
  // New role boots must be durably adopted in SAGE before EITHER local
  // admission opens. A verified no-data pair alone is not work authority.
  const adopted=new Map();
  if(io.durableAdoption===true){
    if(typeof io.adoptBoot!=="function"||typeof io.verifyAdoptedBoot!=="function")
      return out("blocked","vault-admission-open-unverified",identities);
    for(const [role,item] of [["vault-transport",transport],["vault-crypto",crypto]]){
      await io.assertCurrent(request);await io.assertOwner();
      const current=providerObserved(await io.provider(role),role,io.serviceIds[role]),local=localRecord(await io.local(role),role);
      if(current.state!=="healthy"||!local||!same({...current.identity,bootId:local.boot_id},item.identity))
        return out("blocked","vault-private-identity-changed",identities);
      let receipt;try{receipt=await io.adoptBoot(role,request,item.identity,local);}catch{return out("unknown","vault-admission-open-unverified",identities);}
      if(!exact(receipt,["epochId"])||!HEX.test(receipt.epochId)||local.admission==="open"&&local.intent_id!==receipt.epochId)
        return out("unknown","vault-admission-open-unverified",identities);
      adopted.set(role,receipt.epochId);
    }
  }
  // Re-observe exact provider deployment + instance and boot after the proof,
  // then open a previously boot-closed lane under the exact attempt. Never
  // reopen someone else's drain. Opening is independently idempotent per boot.
  for(const [role,item] of [["vault-transport",transport],["vault-crypto",crypto]]){
    await io.assertCurrent(request);await io.assertOwner();
    const current=providerObserved(await io.provider(role),role,io.serviceIds[role]);
    const local=localRecord(await io.local(role),role);
    if(current.state!=="healthy"||!local||!same({...current.identity,bootId:local.boot_id},item.identity))
      return out("blocked","vault-private-identity-changed",identities);
    const epoch=io.durableAdoption===true?adopted.get(role):request.requestId;
    if(io.durableAdoption===true&&await io.verifyAdoptedBoot(role,request,item.identity,epoch)!==true)
      return out("unknown","vault-admission-open-unverified",identities);
    if(local.admission==="closed"){
      await io.assertCurrent(request);
      if(await io.open(role,{boot_id:local.boot_id,intent_id:epoch})!==true)
        return out("unknown","vault-admission-open-unverified",identities);
    }
    const after=localRecord(await io.local(role),role);
    if(!after||after.boot_id!==local.boot_id||after.admission!=="open"||
      ((local.admission==="closed"||io.durableAdoption===true)&&after.intent_id!==epoch))return out("unknown","vault-admission-readback-unverified",identities);
    await io.recordServiceReceipt(role,request,item.identity,"open");
  }
  // Verify both exact boots still open after both independent open operations.
  for(const [role,item] of [["vault-transport",transport],["vault-crypto",crypto]]){
    const current=providerObserved(await io.provider(role),role,io.serviceIds[role]);
    const local=localRecord(await io.local(role),role);
    if(current.state!=="healthy"||!local||local.admission!=="open"||
       !same({...current.identity,bootId:local.boot_id},item.identity)||
       io.durableAdoption===true&&(local.intent_id!==adopted.get(role)||await io.verifyAdoptedBoot(role,request,item.identity,adopted.get(role))!==true))
      return out("blocked","vault-private-identity-changed",identities);
  }
  await io.assertCurrent(request);await io.assertOwner();
  if(!validVaultWakeRequest(request,now())||date(proof.checkedAt)<now()-60000)return out("blocked","vault-proof-expired",identities);
  return out("ready","vault-pair-ready",{...identities,proof});
}
