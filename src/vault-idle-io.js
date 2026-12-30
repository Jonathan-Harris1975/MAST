// Source-only adapter for the staged durable Vault idle controller.
// Existing owner mailbox and provider reads use the restricted MAST lanes.
// Dedicated custody/idle control identities are independent and default-off.
// No credential is created here, no generic provider pause is exposed.
import {createHash,randomUUID} from "node:crypto";
import {GetObjectCommand} from "@aws-sdk/client-s3";
import {soleHealthyInstance} from "./rams-power-ledger.js";
import {VAULT_WAKE_ROOT,vaultWakeKeys} from "./vault-wake-control.js";
import {createSageStateClient,fetchThroughSage} from "./sage-egress.js";
const roles=["vault-crypto","vault-transport"];
const ROOT="https://sage.jonathan-harris.online/v1/control/vault-idle";
const CUSTODY="https://sage.jonathan-harris.online/v1/control/vault-work-custody";
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{32}$/;
const HASH=/^[a-f0-9]{64}$/;
const DIGEST=/^sha256:[a-f0-9]{64}$/;
const TOKEN=/^[A-Za-z0-9_-]{43,86}$/;
const R2TAG=/^"[a-f0-9]{32}(?:-\d+)?"$/;
const PLANETAG=/^"[a-f0-9]{64}"$/;
const STATUS=["ALLOCATING","STARTING","HEALTHY","UNHEALTHY","STOPPING","SLEEPING"];
const REASONS=new Set(["vault-provider-starting","vault-provider-blocked","vault-provider-unverified","vault-prior-resume-held",
 "vault-attempt-expired","vault-provider-epoch-changed","vault-resume-unverified","vault-private-local-unverified",
 "vault-identity-unverified","vault-private-pair-proof-unverified","vault-private-identity-changed","vault-admission-open-unverified",
 "vault-admission-readback-unverified","vault-proof-expired","vault-pair-ready","vault-controller-unverified"]);
const obj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const keys=(v,k)=>obj(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const match=(v,re)=>typeof v==="string"&&re.test(v);
const int=v=>Number.isSafeInteger(v)&&v>=0;
const sort=v=>Array.isArray(v)?v.map(sort):obj(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort(v[k])])):v;
const same=(a,b)=>JSON.stringify(sort(a))===JSON.stringify(sort(b));
const canonical=v=>JSON.stringify(sort(v));
const sha=v=>createHash("sha256").update(JSON.stringify(v),"utf8").digest("hex");
const time=v=>{
 if(typeof v!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(v))return NaN;
 const parsed=Date.parse(v);return Number.isFinite(parsed)&&new Date(parsed).toISOString().slice(0,19)===v.slice(0,19)?parsed:NaN;
};
const fresh=(v,now)=>Number.isFinite(time(v))&&time(v)<=now+5000&&time(v)>=now-60000;
const iso=n=>new Date(n).toISOString();
const need=(v,reason)=>{if(!v)throw Error(reason);};
export const vaultIdleEnabled=(env=process.env)=>env.MAST_VAULT_IDLE_ENABLED==="true";
const privateOrigin={"vault-crypto":"http://hive-vault-crypto.hive-vault.internal:8000","vault-transport":"http://hive-vault-transport.hive-vault.internal:8000"};
const roleCheck=r=>need(roles.includes(r),"vault-idle-role-invalid");
async function boundedJson(response,max=4096){
 need(response.status===200&&response.headers.get("content-type")?.startsWith("application/json")&&!response.headers.has("location")&&response.body,
  "vault-idle-response-unverified");
 const declared=response.headers.get("content-length");
 need(declared===null||/^[0-9]+$/.test(declared)&&Number(declared)<=max,"vault-idle-response-too-large");
 const reader=response.body.getReader();let n=0;const chunks=[];
 try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;need(n<=max,"vault-idle-response-too-large");chunks.push(Buffer.from(value));}
  need(declared===null||Number(declared)===n,"vault-idle-response-length-mismatch");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
 }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function retainedRequest(v,now){
 return keys(v,["version","service","actor","requestId","requestedAt","expiresAt"])&&v.version===1&&v.service==="vault-pair"&&v.actor==="hive-owner"&&
  match(v.requestId,HEX)&&Number.isFinite(time(v.requestedAt))&&Number.isFinite(time(v.expiresAt))&&time(v.requestedAt)<=now+5000&&
  time(v.expiresAt)>time(v.requestedAt)&&time(v.expiresAt)-time(v.requestedAt)<=300000;
}
function retainedIdentity(v,role,ids){
 return keys(v,["serviceId","deploymentId","instanceId","bootId"])&&v.serviceId===ids[role]&&[v.serviceId,v.deploymentId,v.instanceId].every(x=>match(x,UUID))&&match(v.bootId,HEX);
}
function retainedReceipt(v,request,ids,now){
 if(!keys(v,["version","service","actor","requestId","observedAt","state","reason","providerPauseSafe","transport","crypto","proof"])||
  v.version!==1||v.service!=="vault-pair"||v.actor!=="hive-owner"||v.requestId!==request.requestId||v.providerPauseSafe!==false||
  !["starting","ready","blocked","unknown"].includes(v.state)||!REASONS.has(v.reason)||!Number.isFinite(time(v.observedAt))||
  time(v.observedAt)<time(request.requestedAt)||time(v.observedAt)>now+5000||
  v.transport!==null&&!retainedIdentity(v.transport,"vault-transport",ids)||v.crypto!==null&&!retainedIdentity(v.crypto,"vault-crypto",ids))return false;
 if(v.state!=="ready")return v.reason!=="vault-pair-ready"&&v.proof===null;
 return v.reason==="vault-pair-ready"&&retainedIdentity(v.transport,"vault-transport",ids)&&retainedIdentity(v.crypto,"vault-crypto",ids)&&
  keys(v.proof,["proofId","checkedAt"])&&match(v.proof.proofId,HEX)&&Number.isFinite(time(v.proof.checkedAt))&&
  time(v.observedAt)<=time(request.expiresAt)&&time(v.proof.checkedAt)>=time(request.requestedAt)&&time(v.proof.checkedAt)<=time(v.observedAt)+5000&&
  time(v.observedAt)-time(v.proof.checkedAt)<=60000;
}
// Canonical nonsecret service epoch projection shared with the future SAGE
// idle provider proof. Raw provider timestamps (including microseconds) are
// preserved; no provider credentials, definitions or environment are hashed.
export function vaultProviderEpochProjection(service,role,id){
 roleCheck(role);
 need(obj(service)&&service.id===id&&match(id,UUID)&&match(service.app_id,UUID)&&service.name==="hive-"+role&&
  ["HEALTHY","PAUSED"].includes(service.status)&&match(service.latest_deployment_id,UUID)&&
  typeof service.version==="string"&&service.version.length>0&&Number.isFinite(time(service.updated_at)),"vault-idle-provider-service-unverified");
 const rawActive=service.active_deployment_id,active=rawActive==null||rawActive===""?null:rawActive,latest=service.latest_deployment_id;
 need(active===null||match(active,UUID),"vault-idle-provider-active-identity-invalid");
 need(service.status==="HEALTHY"?active===latest:[null,latest].includes(active),"vault-idle-provider-deployment-unverified");
 const pausedAt=service.status==="PAUSED"?service.paused_at:null;
 need(service.status==="HEALTHY"||Number.isFinite(time(pausedAt)),"vault-idle-provider-pause-epoch-unverified");
 const groups=service.state?.desired_deployment?.groups,auto=service.state?.auto_release?.groups;
 need(Array.isArray(groups)&&groups.length===1&&obj(groups[0])&&Array.isArray(groups[0].deployment_ids)&&
  (groups[0].deployment_ids.length===1&&groups[0].deployment_ids[0]===latest||service.status==="PAUSED"&&groups[0].deployment_ids.length===0)&&
  (groups[0].name==null||typeof groups[0].name==="string")&&(auto==null||Array.isArray(auto)&&auto.length===0),"vault-idle-provider-rollout-unverified");
 return {version:1,role,serviceId:id,appId:service.app_id,status:service.status,latestDeploymentId:latest,activeDeploymentId:active,
  providerVersion:service.version,updatedAt:service.updated_at,pausedAt,desiredGroups:groups.map(g=>({name:g.name??null,deploymentIds:g.deployment_ids})),
  autoReleaseGroups:auto??null};
}
export const vaultProviderEpochHash=(service,role,id)=>sha(vaultProviderEpochProjection(service,role,id));
const providerKeys=["version","role","serviceId","deploymentId","instanceId","releaseHash","manifestDigest","epochHash","state","privateVerified","activeInstances","pausedAt","observedAt"];
function checkProviderProof(proof,epoch,instances,manifest,now){
 need(keys(proof,providerKeys)&&proof.version===1&&proof.role===epoch.role&&proof.serviceId===epoch.serviceId&&
  proof.deploymentId===epoch.latestDeploymentId&&proof.epochHash===sha(epoch)&&proof.manifestDigest===manifest&&match(proof.releaseHash,HASH)&&
  proof.privateVerified===true&&fresh(proof.observedAt,now)&&proof.activeInstances===instances.length&&
  proof.state===epoch.status.toLowerCase()&&proof.pausedAt===epoch.pausedAt,"vault-idle-provider-proof-unverified");
 if(epoch.status==="HEALTHY")need(instances.length===1&&instances[0].status==="HEALTHY"&&proof.instanceId===instances[0].id&&
  (!Object.hasOwn(instances[0],"deployment_id")||instances[0].deployment_id===epoch.latestDeploymentId),"vault-idle-provider-membership-unverified");
 else need(instances.length===0&&proof.instanceId===null,"vault-idle-provider-pause-unverified");
 return proof;
}
export function createVaultIdleIO({env=process.env,bucket,stateKey,stateFetch=fetch,providerFetch=fetch,privateFetch=fetch,custodyFetch=fetch,idleFetch=fetch,now=Date.now}={}){
 if(!vaultIdleEnabled(env))return {enabled:false};
 need(env.MAST_VAULT_IDLE_RESTORE_VERIFIED==="true"&&env.MAST_VAULT_IMMUTABLE_WAKE_ENABLED==="true"&&env.MAST_VAULT_WAKE_ENABLED==="true"&&
  env.MAST_VAULT_PRIVATE_READINESS_VERIFIED==="true"&&env.MAST_SAGE_STATE_ENABLED==="true"&&env.MAST_SAGE_RUNTIME_ENABLED==="true"&&
  env.MAST_SAGE_EDGE_URL==="https://sage.jonathan-harris.online"&&bucket==="metasystem"&&stateKey===VAULT_WAKE_ROOT&&
  typeof stateFetch==="function"&&typeof providerFetch==="function","vault-idle-adapter-unconfigured");
 // Always construct the existing constrained SAGE state client; no direct
 // S3/R2 client may be supplied. The only reads are fixed owner-wake keys.
 const client=createSageStateClient(env,stateFetch);
 const ids={"vault-crypto":env.MAST_KOYEB_VAULT_CRYPTO_ID,"vault-transport":env.MAST_KOYEB_VAULT_TRANSPORT_ID};
 const owner=env.KOYEB_SERVICE_ID,ownerInstance=env.KOYEB_INSTANCE_ID,providerToken=env.KOYEB_TOKEN;
 const digests={"vault-crypto":env.MAST_VAULT_CRYPTO_MANIFEST_DIGEST,"vault-transport":env.MAST_VAULT_TRANSPORT_MANIFEST_DIGEST};
 need([...Object.values(ids),owner,ownerInstance].every(x=>match(x,UUID))&&new Set([...Object.values(ids),owner,ownerInstance]).size===4&&
  Object.values(ids).every(x=>![env.KOYEB_SERVICE_ID_AIMS,env.KOYEB_SERVICE_ID_RAMS,env.KOYEB_SERVICE_ID_HIVE].includes(x))&&
  Object.values(digests).every(x=>match(x,DIGEST))&&new Set(Object.values(digests)).size===2&&typeof providerToken==="string"&&providerToken,
  "vault-idle-role-identity-unverified");
 const credentialNames=["MAST_VAULT_WORK_CONTROL_TOKEN","MAST_VAULT_IDLE_CONTROL_TOKEN","MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN","MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN"];
 const credentials=credentialNames.map(k=>env[k]);
 need(credentials.every(x=>match(x,TOKEN))&&new Set(credentials).size===credentials.length&&credentials.every(token=>
  !Object.entries(env).some(([key,value])=>!credentialNames.includes(key)&&/TOKEN|KEY|SECRET|PASSWORD/.test(key)&&value===token)),
  "vault-idle-independent-identities-unverified");
 const localTokens={"vault-crypto":env.MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN,"vault-transport":env.MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN};
 const call=async(fetcher,base,path,token,method="GET",body,conditional={})=>{
  need(path.startsWith("/")&&!path.includes("?")&&!path.includes("#")&&!path.includes("..")&&!path.includes("//"),"vault-idle-route-invalid");
  const response=await fetcher(base+path,{method,redirect:"error",signal:AbortSignal.timeout(20000),
   headers:{authorization:"Bearer "+token,accept:"application/json",...(body===undefined?{}:{"content-type":"application/json"}),...conditional},
   ...(body===undefined?{}:{body:canonical(body)})});
  need(!response.redirected&&!response.headers.has("location")&&response.headers.get("cache-control")?.includes("no-store"),"vault-idle-response-policy-unverified");
  return response;
 };
 const idle=(path,method="GET",body,headers)=>call(idleFetch,ROOT,path,env.MAST_VAULT_IDLE_CONTROL_TOKEN,method,body,headers);
 const custody=(role,path,method="GET",body)=>{
  roleCheck(role);return call(custodyFetch,CUSTODY,"/"+role+path,env.MAST_VAULT_WORK_CONTROL_TOKEN,method,body);
 };
 const idleRecord=async(path,{missing=false}={})=>{
  const r=await idle(path);
  if(missing&&r.status===404&&r.headers.get("x-sage-state-result")==="missing")return null;
  need(r.status===200,"vault-idle-record-unverified");return boundedJson(r);
 };
 const custodyRecord=async(role,path,{missing=false}={})=>{
  const r=await custody(role,path);
  // An unavailable control read is never proof of a mutation or absent work.
  if(missing&&r.status===404)return null;
  return boundedJson(r);
 };
 const readPlan=async()=>{
  const r=await idle("/plan");
  if(r.status===404&&r.headers.get("x-sage-state-result")==="missing")return null;
  const etag=r.headers.get("etag");
  need(r.status===200&&r.headers.get("x-sage-state-result")==="read"&&match(etag,PLANETAG),"vault-idle-plan-read-unverified");
  return {etag,value:await boundedJson(r,16384)};
 };
 const retainedRead=async key=>{
  try{
   const packet=await client.send(new GetObjectCommand({Bucket:bucket,Key:key}));
   need(match(packet?.ETag,R2TAG),"vault-owner-mailbox-etag-invalid");
   const raw=await packet.Body.transformToString();need(Buffer.byteLength(raw)<=4096,"vault-owner-mailbox-too-large");
   return {etag:packet.ETag,value:JSON.parse(raw)};
  }catch(e){if(e?.name==="NoSuchKey")return null;throw e;}
 };
 const ownerMailbox=async()=>{
  const pointer=await retainedRead(vaultWakeKeys.active);
  if(!pointer)return {pointer:null,request:null,receipt:null};
  need(retainedRequest(pointer.value,now()),"vault-owner-mailbox-invalid");
  const request=await retainedRead(vaultWakeKeys.request(pointer.value.requestId));
  need(request&&retainedRequest(request.value,now())&&same(request.value,pointer.value),"vault-owner-request-unverified");
  const receipt=await retainedRead(vaultWakeKeys.receipt(pointer.value.requestId));
  need(!receipt||retainedReceipt(receipt.value,request.value,ids,now()),"vault-owner-receipt-unverified");
  return {pointer,request,receipt};
 };
 const mailboxHash=(m,grantRevision)=>sha({version:1,activeEtag:m.pointer?.etag??null,requestEtag:m.request?.etag??null,
  receiptEtag:m.receipt?.etag??null,grantRevision});
 const readDemand=async()=>{
  const previous=await ownerMailbox();
  // Not inferred from old R2 pointers: the dedicated authority must provide
  // complete current owner-grant/relay proof and the COMMON atomically
  // fenced D1 owner-demand revision consumed at provider dispatch.
  const grant=await idleRecord("/owner-grants"),d=await idleRecord("/demand");
  const after=await ownerMailbox(),grantLater=await idleRecord("/owner-grants");
  need(same(previous,after),"vault-owner-mailbox-changed");
  const {observedAt:grantObserved,...grantStable}=grant||{}, {observedAt:grantLaterObserved,...grantLaterStable}=grantLater||{};
  need(fresh(grantObserved,now())&&fresh(grantLaterObserved,now())&&same(grantStable,grantLaterStable),"vault-owner-grants-changed");
  need(keys(grant,["version","scope","observedAt","revision","complete","active","unresolved","coverageSince","lastActivityAt"])&&
   grant.version===1&&grant.scope==="all-vault-owner-grants-and-browser-relay"&&fresh(grant.observedAt,now())&&match(grant.revision,HASH)&&
   grant.complete===true&&int(grant.active)&&int(grant.unresolved)&&Number.isFinite(time(grant.coverageSince))&&time(grant.coverageSince)<=now()&&
   (grant.lastActivityAt===null||Number.isFinite(time(grant.lastActivityAt))&&time(grant.lastActivityAt)<=now()),"vault-owner-grants-unverified");
  need(keys(d,["version","observedAt","revision","activeOwnerDemand","unresolvedOwnerDemand","idleSince","complete","demandEvidenceHash"])&&
   d.version===1&&fresh(d.observedAt,now())&&match(d.revision,HASH)&&d.complete===true&&typeof d.activeOwnerDemand==="boolean"&&
   typeof d.unresolvedOwnerDemand==="boolean"&&d.demandEvidenceHash===mailboxHash(after,grant.revision)&&Number.isFinite(time(d.idleSince))&&
   time(d.idleSince)<=now(),"vault-common-demand-unverified");
  const req=after.request?.value,receipt=after.receipt?.value,actualActive=grant.active>0||!!req&&time(req.expiresAt)>now();
  const actualUnknown=grant.unresolved>0||!!req&&(!receipt||receipt.state!=="ready");
  const latest=Math.max(time(grant.coverageSince),grant.lastActivityAt===null?0:time(grant.lastActivityAt),req?time(req.expiresAt):0,receipt?time(receipt.observedAt):0);
  // Any disagreement is held rather than downgrading a new owner wake to idle.
  need((!actualActive||d.activeOwnerDemand)&&(!actualUnknown||d.unresolvedOwnerDemand)&&
   (d.activeOwnerDemand||d.unresolvedOwnerDemand||time(d.idleSince)>=latest),"vault-owner-demand-evidence-conflict");
  const {demandEvidenceHash,...value}=d;return value;
 };
 const instanceRead=async id=>{
  const u=new URL("https://app.koyeb.com/v1/instances");u.searchParams.set("service_id",id);u.searchParams.set("limit","100");u.searchParams.set("offset","0");
  for(const status of STATUS)u.searchParams.append("statuses",status);
  return boundedJson(await fetchThroughSage(u.href,{method:"GET",redirect:"error",headers:{authorization:"Bearer "+providerToken},signal:AbortSignal.timeout(5000)},env,providerFetch),1048576);
 };
 const assertOwner=async()=>need(soleHealthyInstance(await instanceRead(owner),owner,ownerInstance),"vault-idle-owner-not-exclusive");
 const providerService=async role=>{
  roleCheck(role);const r=await fetchThroughSage("https://app.koyeb.com/v1/services/"+ids[role],{method:"GET",redirect:"error",
   headers:{authorization:"Bearer "+providerToken},signal:AbortSignal.timeout(5000)},env,providerFetch);
  return (await boundedJson(r,1048576)).service;
 };
 const verifiedInventory=(inventory,first,role)=>{
  need(obj(inventory)&&Array.isArray(inventory.instances)&&inventory.offset===0&&int(inventory.count)&&inventory.count===inventory.instances.length&&inventory.count<=100&&
   inventory.instances.every(i=>obj(i)&&match(i.id,UUID)&&i.service_id===ids[role]&&i.app_id===first.appId&&STATUS.includes(i.status))&&
   new Set(inventory.instances.map(i=>i.id)).size===inventory.instances.length,"vault-idle-provider-inventory-unverified");
  return inventory.instances;
 };
 const providerProof=async role=>{
  const first=vaultProviderEpochProjection(await providerService(role),role,ids[role]),inventory=verifiedInventory(await instanceRead(ids[role]),first,role);
  const proof=await idleRecord("/roles/"+role+"/provider");
  const lastInventory=verifiedInventory(await instanceRead(ids[role]),first,role),last=vaultProviderEpochProjection(await providerService(role),role,ids[role]);
  const membership=rows=>rows.map(i=>({id:i.id,status:i.status,service_id:i.service_id,app_id:i.app_id,deployment_id:i.deployment_id??null})).sort((a,b)=>a.id.localeCompare(b.id));
  need(same(first,last)&&same(membership(inventory),membership(lastInventory)),"vault-idle-provider-epoch-changed");
  return checkProviderProof(proof,first,lastInventory,digests[role],now());
 };
 const local=(role,action,body)=>{
  roleCheck(role);need(["status","drain","open"].includes(action),"vault-idle-local-action-denied");
  if(action==="status")need(body===undefined,"vault-idle-local-body-denied");
  else need(keys(body,["boot_id","intent_id"])&&match(body.boot_id,HEX)&&match(body.intent_id,HEX),"vault-idle-local-body-denied");
  return call(privateFetch,privateOrigin[role],"/admin/lifecycle"+(action==="status"?"":"/"+action),localTokens[role],action==="status"?"GET":"POST",body);
 };
 const verifySignedDrain=async(role,plan)=>{
  roleCheck(role);
  const x=plan?.identities?.[role],attempt=plan?.attemptId;
  need(x?.serviceId===ids[role]&&match(x.bootId,HEX)&&match(x.epochId,HEX)&&int(x.initialRevision)&&match(attempt,HEX),
   "vault-drain-proof-plan-unverified");
  const gate=await custodyRecord(role,"/status");
  need(gate?.schema==="vault-durable-work/v1"&&gate.role===role&&gate.bootId===x.bootId&&gate.epochId===x.epochId&&
   gate.revision===x.initialRevision+1&&gate.gateState==="frozen"&&gate.freezeAttemptId===attempt&&gate.active===0&&gate.durablyDrained===true&&
   gate.provider_pause_safe===false&&fresh(gate.observedAt,now()),"vault-drain-proof-gate-unverified");
  const signed=await boundedJson(await call(privateFetch,privateOrigin[role],"/admin/lifecycle/boot-custody-proof/"+attempt,localTokens[role]));
  need(keys(signed,["version","role","requestId","bootId","localIntentId","phase","admission","configured","active","observedAt","proof"])&&
   signed.version===1&&signed.role===role&&signed.requestId===attempt&&signed.bootId===x.bootId&&signed.localIntentId===attempt&&
   signed.phase==="drain"&&signed.admission==="closed"&&signed.configured===true&&signed.active===0&&fresh(signed.observedAt,now())&&
   match(signed.proof,HASH),"vault-signed-drain-proof-unverified");
  // Evidence only, not provider delivery. SAGE must independently verify
  // HMAC, exact common demand/plan/frozen gate and current all-work history.
  const r=await boundedJson(await idle("/roles/"+role+"/drain-proof/"+attempt,"POST",signed));
  const proofHash=createHash("sha256").update(canonical(signed),"utf8").digest("hex");
  need(keys(r,["version","role","attemptId","bootId","epochId","gateRevision","observedAt","proofHash"])&&r.version===1&&r.role===role&&
   r.attemptId===attempt&&r.bootId===x.bootId&&r.epochId===x.epochId&&r.gateRevision===x.initialRevision+1&&
   r.observedAt===signed.observedAt&&r.proofHash===proofHash&&fresh(r.observedAt,now()),"vault-drain-proof-receipt-unverified");
 };
 const verifyPauseDrains=async(role,plan)=>{
  await verifySignedDrain(role,plan);
  if(role==="vault-crypto")await verifySignedDrain("vault-transport",plan);
 };
 const claimPath=(role,id,action="")=>{
  roleCheck(role);need(match(id,HEX)&&["","/dispatch","/observe"].includes(action),"vault-idle-claim-path-denied");
  return "/roles/"+role+"/claims/"+id+action;
 };
 return {
  enabled:true,restoreSameBootSupported:true,now,assertOwner,readPlan,
  async authorizeWake(request,action){
   need(retainedRequest(request,now())&&time(request.expiresAt)>now()&&
    ["start","intent","resume","pair-proof","adopt","open","service-receipt","open-service-receipt","receipt","ready"].includes(action),"vault-owner-wake-permit-input-invalid");
   const plan=await readPlan(),d=await readDemand();
   const p=await idleRecord("/owner-wake-permit/"+request.requestId);
   const later=await readPlan();
   const stable=(!plan&&!later)||plan&&later&&plan.etag===later.etag&&same(plan.value,later.value);
   const phase=plan?.value?.phase??null;
   const open=phase===null||["cancelled","restored"].includes(phase),paused=phase==="paused";
   return stable&&keys(p,["version","requestId","observedAt","planEtag","demandRevision","allowed","disposition","newBootAdoptionVerified"])&&
    p.version===1&&p.requestId===request.requestId&&fresh(p.observedAt,now())&&p.planEtag===(plan?.etag??null)&&
    p.demandRevision===d.revision&&d.activeOwnerDemand===true&&p.allowed===true&&typeof p.newBootAdoptionVerified==="boolean"&&
    (open&&p.disposition==="stable-open"||paused&&["pair-paused","adopted-new-boot"].includes(p.disposition))&&
    (!["open","open-service-receipt","ready"].includes(action)||p.newBootAdoptionVerified===true&&(open||p.disposition==="adopted-new-boot"));
  },
  async adoptBoot(role,request,identity,localEvidence){
   roleCheck(role);await assertOwner();
   need(retainedRequest(request,now())&&time(request.expiresAt)>now()&&match(identity?.bootId,HEX)&&identity.serviceId===ids[role]&&
    localEvidence?.boot_id===identity.bootId&&localEvidence.configured===true,"vault-adoption-input-invalid");
   const verifyProvider=async()=>{
    const p=await providerProof(role);
    need(p.state==="healthy"&&p.serviceId===identity.serviceId&&p.deploymentId===identity.deploymentId&&p.instanceId===identity.instanceId,
     "vault-adoption-provider-changed");return p;
   };
   const checkGate=async(epochId,revision=null)=>{
    const g=await custodyRecord(role,"/status");
    need(g?.schema==="vault-durable-work/v1"&&g.role===role&&g.bootId===identity.bootId&&g.epochId===epochId&&
     g.gateState==="admitting"&&g.freezeAttemptId===null&&g.provider_pause_safe===false&&int(g.revision)&&g.revision>0&&
     fresh(g.observedAt,now())&&(revision===null||g.revision===revision),"vault-adoption-gate-unverified");
   };
   const provider=await verifyProvider(),path="/roles/"+role+"/adopt/"+request.requestId;
   const verifyReceipt=async r=>{
    need(keys(r,["version","role","requestId","bootId","epochId","gateRevision","releaseHash","manifestDigest","providerEpochHash","adoptedAt"])&&
     r.version===1&&r.role===role&&r.requestId===request.requestId&&r.bootId===identity.bootId&&match(r.epochId,HEX)&&
     int(r.gateRevision)&&r.gateRevision>0&&r.releaseHash===provider.releaseHash&&r.manifestDigest===provider.manifestDigest&&
     r.providerEpochHash===provider.epochHash&&Number.isFinite(time(r.adoptedAt))&&time(r.adoptedAt)>=time(request.requestedAt)&&time(r.adoptedAt)<=now()+5000,
     "vault-adoption-receipt-unverified");
    await checkGate(r.epochId,r.gateRevision);const {observedAt:_first,...stable}=provider,{observedAt:_later,...later}=await verifyProvider();
    need(same(stable,later),"vault-adoption-provider-changed");
    return {epochId:r.epochId};
   };
   const existing=await idleRecord(path,{missing:true});
   if(existing)return verifyReceipt(existing);
   // Already-open boot may be independently accepted from its existing
   // authoritative gate; no new adoption or local mutation for a new owner request.
   if(localEvidence.phase==="open"&&localEvidence.admission==="open"&&match(localEvidence.intent_id,HEX)){
    await checkGate(localEvidence.intent_id);return {epochId:localEvidence.intent_id};
   }
   need(localEvidence.phase==="boot_closed"&&localEvidence.admission==="closed"&&localEvidence.active===0&&localEvidence.intent_id===null,
    "vault-adoption-local-not-cold");
   const challenge=await idleRecord(path+"/challenge");
   need(keys(challenge,["version","role","requestId","nonce","observedAt","issued"])&&challenge.version===1&&challenge.role===role&&
    challenge.requestId===request.requestId&&match(challenge.nonce,HEX)&&fresh(challenge.observedAt,now())&&challenge.issued===true,
    "vault-adoption-challenge-held");
   const signed=await boundedJson(await call(privateFetch,privateOrigin[role],"/admin/lifecycle/boot-custody-proof/"+challenge.nonce,localTokens[role]));
   need(keys(signed,["version","role","requestId","bootId","localIntentId","phase","admission","configured","active","observedAt","proof"])&&
    signed.version===1&&signed.role===role&&signed.requestId===challenge.nonce&&signed.bootId===identity.bootId&&signed.localIntentId===null&&
    signed.phase==="boot_closed"&&signed.admission==="closed"&&signed.configured===true&&signed.active===0&&fresh(signed.observedAt,now())&&
    time(signed.observedAt)>=time(challenge.observedAt)-5000&&match(signed.proof,HASH),"vault-adoption-signed-boot-unverified");
   // Role+SAGE alone know the custody token; MAST never sees it or attempts
   // signature verification. SAGE independently verifies HMAC, provider,
   // owner gate, history, nonce and global all-boot custody before mutation.
   const result=await boundedJson(await idle(path,"POST",signed)),readback=await idleRecord(path);
   need(same(result,readback),"vault-adoption-readback-unverified");
   return verifyReceipt(readback);
  },
  async verifyAdoptedBoot(role,identity,epochId){
   roleCheck(role);need(match(epochId,HEX)&&match(identity?.bootId,HEX)&&identity.serviceId===ids[role],"vault-adoption-input-invalid");
   const g=await custodyRecord(role,"/status"),p=await providerProof(role);
   return p.state==="healthy"&&p.serviceId===identity.serviceId&&p.deploymentId===identity.deploymentId&&p.instanceId===identity.instanceId&&
    g?.schema==="vault-durable-work/v1"&&g.role===role&&g.bootId===identity.bootId&&g.epochId===epochId&&g.gateState==="admitting"&&
    g.freezeAttemptId===null&&g.provider_pause_safe===false&&fresh(g.observedAt,now());
  },
  async writePlan(value,condition){
   await assertOwner();
   const valid=keys(condition,["IfMatch"])&&match(condition.IfMatch,PLANETAG)||keys(condition,["IfNoneMatch"])&&condition.IfNoneMatch==="*";
   need(valid&&obj(value)&&Buffer.byteLength(canonical(value))<=16384,"vault-idle-plan-condition-invalid");
   const headers=condition.IfMatch?{"if-match":condition.IfMatch}:{"if-none-match":"*"};
   const response=await idle("/plan","PUT",value,headers),etag=response.headers.get("etag");
   need(response.status===200&&response.headers.get("x-sage-state-result")==="written"&&match(etag,PLANETAG),"vault-idle-plan-write-unverified");
   return {etag};
  },
  readDemand,readHistory:()=>idleRecord("/history"),
  newIdentity:()=>randomUUID().replaceAll("-",""),
  async snapshot(role){
   const provider=await providerProof(role),gate=await custodyRecord(role,"/status");
   let localStatus=null;
   if(provider.state==="healthy"){const evidence=await boundedJson(await local(role,"status"));localStatus={observedAt:iso(now()),evidence};}
   return {provider,gate,local:localStatus};
  },
  async freezeRole(role,expected,attemptId){
   await assertOwner();need(keys(expected,["bootId","epochId","revision"])&&match(expected.bootId,HEX)&&
    match(expected.epochId,HEX)&&int(expected.revision)&&match(attemptId,HEX),"vault-idle-freeze-invalid");
   return boundedJson(await custody(role,"/freeze","POST",{version:1,service:role,...expected,attemptId}));
  },
  readFreezeReceipt:(role,attemptId)=>{need(match(attemptId,HEX),"vault-idle-attempt-invalid");return custodyRecord(role,"/freeze-receipt/"+attemptId,{missing:true});},
  readThawReceipt:(role,attemptId)=>{need(match(attemptId,HEX),"vault-idle-attempt-invalid");return custodyRecord(role,"/reopen-receipt/"+attemptId,{missing:true});},
  async drainLocal(role,body){await assertOwner();return boundedJson(await local(role,"drain",body));},
  async openLocal(role,body){await assertOwner();return boundedJson(await local(role,"open",body));},
  async thawRole(role,expected,next,attemptId){
   await assertOwner();need(keys(expected,["bootId","epochId","revision"])&&keys(next,["bootId","epochId"])&&match(attemptId,HEX)&&
    match(expected.bootId,HEX)&&match(expected.epochId,HEX)&&int(expected.revision)&&next.bootId===expected.bootId&&next.epochId===attemptId&&
    next.epochId!==expected.epochId,"vault-idle-reopen-invalid");
   return boundedJson(await custody(role,"/open","POST",{version:1,service:role,...expected,attemptId,newBootId:next.bootId,newEpochId:next.epochId}));
  },
  async verifyRuntimeEpoch(role,boot,epoch){
   const g=await custodyRecord(role,"/status"),l=await boundedJson(await local(role,"status"));
   return g?.schema==="vault-durable-work/v1"&&g.role===role&&g.bootId===boot&&g.epochId===epoch&&g.gateState==="admitting"&&
    g.freezeAttemptId===null&&fresh(g.observedAt,now())&&g.provider_pause_safe===false&&l?.schema==="vault-lifecycle/v1"&&l.service===role&&
    l.boot_id===boot&&l.intent_id===epoch&&l.admission==="open"&&l.phase==="open"&&l.configured===true&&
    l.provider_pause_safe===false&&l.cross_service_ready===false;
  },
  async claimPause(role,data){
   await assertOwner();roleCheck(role);
   need(keys(data,["attemptId","identity","gateRevision","demandRevision"])&&match(data.attemptId,HEX)&&match(data.demandRevision,HASH)&&int(data.gateRevision),
    "vault-idle-claim-invalid");
   const plan=await readPlan(),phase=role==="vault-crypto"?"crypto-pause-claimed":"transport-pause-claimed";
   need(plan?.value?.attemptId===data.attemptId&&plan.value.phase===phase&&plan.value.initialDemandRevision===data.demandRevision&&
    same(plan.value.identities?.[role],data.identity)&&data.gateRevision===data.identity.initialRevision+1,"vault-idle-claim-plan-mismatch");
   const d=await readDemand();need(d.revision===data.demandRevision&&!d.activeOwnerDemand&&!d.unresolvedOwnerDemand,"vault-idle-claim-demand-changed");
   await verifyPauseDrains(role,plan.value);
   return boundedJson(await idle(claimPath(role,data.attemptId),"POST",{version:1,role,attemptId:data.attemptId,demandRevision:data.demandRevision,planEtag:plan.etag}));
  },
  readPauseClaim:(role,id)=>idleRecord(claimPath(role,id),{missing:true}),
  async dispatchPause(role,claim){
   await assertOwner();need(claim?.role===role&&match(claim.attemptId,HEX)&&match(claim.claimId,HEX)&&match(claim.demandRevision,HASH),"vault-idle-dispatch-invalid");
   const saved=await idleRecord(claimPath(role,claim.attemptId)),d=await readDemand();
   need(same(saved,claim)&&d.revision===claim.demandRevision&&!d.activeOwnerDemand&&!d.unresolvedOwnerDemand,"vault-idle-dispatch-evidence-changed");
   const plan=await readPlan();need(plan?.value?.attemptId===claim.attemptId&&plan.value.initialDemandRevision===claim.demandRevision,
    "vault-idle-dispatch-plan-changed");await verifyPauseDrains(role,plan.value);
   // The SAGE receiver must atomically consume one-use delivery conditional
   // on the COMMON demand revision, all frozen work and exact release proof.
   // This adapter sends only the exact claimId, never a provider token/URL.
   return boundedJson(await idle(claimPath(role,claim.attemptId,"/dispatch"),"POST",{claimId:claim.claimId}));
  },
  async observePause(role,claim){
   need(claim?.role===role&&match(claim.attemptId,HEX)&&match(claim.claimId,HEX),"vault-idle-observe-invalid");
   const delivery=await idleRecord(claimPath(role,claim.attemptId,"/dispatch"),{missing:true});
   need(keys(delivery,["version","role","attemptId","claimId","demandRevision","deliveredAt"])&&delivery.version===1&&
    ["role","attemptId","claimId","demandRevision"].every(k=>delivery[k]===claim[k])&&Number.isFinite(time(delivery.deliveredAt))&&
    time(delivery.deliveredAt)>=time(claim.claimedAt)&&time(delivery.deliveredAt)<=now()+5000,"vault-idle-delivery-unverified");
   // GET must independently refresh provider evidence even for a prior
   // immutable receipt. Explicit missing alone permits metadata reconciliation
   // POST. That route may never invoke provider power.
   const path=claimPath(role,claim.attemptId,"/observe"),existing=await idleRecord(path,{missing:true});
   if(existing)return existing;
   return boundedJson(await idle(path,"POST",{claimId:claim.claimId}));
  },
  confirmOwnerWake:attemptId=>{need(match(attemptId,HEX),"vault-idle-attempt-invalid");return idleRecord("/owner-wake/"+attemptId,{missing:true});},
 };
}
