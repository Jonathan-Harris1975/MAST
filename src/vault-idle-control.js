// Source-only Vault idle coordinator. This module is not scheduled, does not
// create credentials or call Koyeb, and never treats a process-local drain as
// authority to pause. The dependency adapter must implement the independently
// authenticated SAGE custody, owner-demand, provider and CAS contracts.
const roles=["vault-crypto","vault-transport"];
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HEX=/^[a-f0-9]{32}$/;
const HASH=/^[a-f0-9]{64}$/;
const DIGEST=/^sha256:[a-f0-9]{64}$/;
const TI=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/;
export const VAULT_IDLE_AFTER_MS=300000;
const FRESH=60000;
const keys=(v,k)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const match=(v,re)=>typeof v==="string"&&re.test(v);
const time=v=>typeof v==="string"&&TI.test(v)?Date.parse(v):NaN;
const fresh=(v,now)=>Number.isFinite(time(v))&&time(v)<=now+5000&&time(v)>=now-FRESH;
const int=v=>Number.isSafeInteger(v)&&v>=0;
const sorted=v=>Array.isArray(v)?v.map(sorted):v!==null&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
const same=(a,b)=>JSON.stringify(sorted(a))===JSON.stringify(sorted(b));
const iso=now=>new Date(now).toISOString();
const OUT=(state,reason)=>({state,reason,providerPauseSafe:false});
const gateLanes=role=>role==="vault-crypto"?["seal","owner-inbound","owner-outbound"]:["transport"];
const gateKeys=["schema","role","bootId","epochId","revision","gateState","active","lanes","durablyDrained","provider_pause_safe","observedAt","gateUpdatedAt","lastWorkActivityAt","freezeAttemptId"];
const localKeys=["schema","service","boot_id","intent_id","configured","admission","active","phase","locally_drained","provider_pause_safe","cross_service_ready"];
function validGate(g,role,now){
 return keys(g,gateKeys)&&fresh(g.observedAt,now)&&Number.isFinite(time(g.gateUpdatedAt))&&time(g.gateUpdatedAt)<=time(g.observedAt)+5000&&
  (g.lastWorkActivityAt===null||Number.isFinite(time(g.lastWorkActivityAt))&&time(g.lastWorkActivityAt)<=time(g.observedAt)+5000)&&g.schema==="vault-durable-work/v1"&&g.role===role&&
  match(g.bootId,HEX)&&match(g.epochId,HEX)&&int(g.revision)&&g.revision>=1&&["admitting","frozen"].includes(g.gateState)&&int(g.active)&&
  (g.gateState==="admitting"?g.freezeAttemptId===null:match(g.freezeAttemptId,HEX))&&
  keys(g.lanes,gateLanes(role))&&Object.values(g.lanes).every(int)&&Object.values(g.lanes).reduce((a,b)=>a+b,0)===g.active&&
  g.durablyDrained===(g.gateState==="frozen"&&g.active===0)&&g.provider_pause_safe===false;
}
function validLocal(v,role,now){
 const l=v?.evidence;
 return keys(v,["observedAt","evidence"])&&fresh(v.observedAt,now)&&keys(l,localKeys)&&l.schema==="vault-lifecycle/v1"&&l.service===role&&
  match(l.boot_id,HEX)&&(l.intent_id===null||match(l.intent_id,HEX))&&l.configured===true&&int(l.active)&&
  l.provider_pause_safe===false&&l.cross_service_ready===false&&(
    l.phase==="open"&&l.admission==="open"&&match(l.intent_id,HEX)&&l.locally_drained===false||
    l.phase==="drain"&&l.admission==="closed"&&match(l.intent_id,HEX)&&l.locally_drained===(l.active===0)||
    l.phase==="boot_closed"&&l.admission==="closed"&&l.active===0&&l.intent_id===null&&l.locally_drained===false);
}
const providerKeys=["version","role","serviceId","deploymentId","instanceId","releaseHash","manifestDigest","epochHash","state","privateVerified","activeInstances","pausedAt","observedAt"];
function validProvider(p,role,now){
 return keys(p,providerKeys)&&p.version===1&&p.role===role&&match(p.serviceId,UUID)&&match(p.deploymentId,UUID)&&
  match(p.releaseHash,HASH)&&match(p.manifestDigest,DIGEST)&&match(p.epochHash,HASH)&&p.privateVerified===true&&fresh(p.observedAt,now)&&(
  p.state==="healthy"&&match(p.instanceId,UUID)&&p.activeInstances===1&&p.pausedAt===null||
  p.state==="paused"&&p.instanceId===null&&p.activeInstances===0&&Number.isFinite(time(p.pausedAt)));
}
const historyKinds=["ingestion","claims","exports","provenance","relay"];
function validHistory(h,now){
 return keys(h,["version","scope","observedAt","domains"])&&h.version===1&&h.scope==="all-vault-boots-all-retained-operations"&&fresh(h.observedAt,now)&&
  keys(h.domains,historyKinds)&&Object.values(h.domains).every(v=>keys(v,["complete","unresolved","ambiguous"])&&v.complete===true&&int(v.unresolved)&&int(v.ambiguous));
}
const historyClear=h=>Object.values(h.domains).every(v=>v.unresolved===0&&v.ambiguous===0);
function validDemand(d,now){
 return keys(d,["version","observedAt","revision","activeOwnerDemand","unresolvedOwnerDemand","idleSince","complete"])&&d.version===1&&
  fresh(d.observedAt,now)&&match(d.revision,HASH)&&typeof d.activeOwnerDemand==="boolean"&&typeof d.unresolvedOwnerDemand==="boolean"&&d.complete===true&&
  Number.isFinite(time(d.idleSince))&&time(d.idleSince)<=now;
}
function snapshotIdentity(s){
 const p=s.provider,g=s.gate,l=s.local.evidence;
 return {serviceId:p.serviceId,deploymentId:p.deploymentId,instanceId:p.instanceId,releaseHash:p.releaseHash,
  manifestDigest:p.manifestDigest,providerEpochHash:p.epochHash,bootId:g.bootId,epochId:g.epochId,initialRevision:g.revision,
  initialLocalIntent:l.intent_id};
}
function validIdentity(x){
 return keys(x,["serviceId","deploymentId","instanceId","releaseHash","manifestDigest","providerEpochHash","bootId","epochId","initialRevision","initialLocalIntent"])&&
  [x.serviceId,x.deploymentId,x.instanceId].every(v=>match(v,UUID))&&[x.releaseHash,x.providerEpochHash].every(v=>match(v,HASH))&&match(x.manifestDigest,DIGEST)&&
  [x.bootId,x.epochId,x.initialLocalIntent].every(v=>match(v,HEX))&&int(x.initialRevision);
}
function sameHealthy(s,x){
 const p=s.provider,g=s.gate,l=s.local.evidence;
 return p.state==="healthy"&&p.serviceId===x.serviceId&&p.deploymentId===x.deploymentId&&p.instanceId===x.instanceId&&
  p.releaseHash===x.releaseHash&&p.manifestDigest===x.manifestDigest&&p.epochHash===x.providerEpochHash&&g.bootId===x.bootId&&g.epochId===x.epochId&&l.boot_id===x.bootId;
}
function exactOpen(s,x){return sameHealthy(s,x)&&s.gate.gateState==="admitting"&&s.gate.revision===x.initialRevision&&
 s.local.evidence.phase==="open"&&s.local.evidence.intent_id===x.initialLocalIntent;}
function exactFrozen(s,x,id){return sameHealthy(s,x)&&s.gate.gateState==="frozen"&&s.gate.revision===x.initialRevision+1&&s.gate.freezeAttemptId===id;}
function exactDrained(s,x,id){
 return exactFrozen(s,x,id)&&s.gate.durablyDrained&&s.local.evidence.phase==="drain"&&s.local.evidence.intent_id===id&&s.local.evidence.locally_drained;
}
function allSettled(s){return s.gate.active===0&&s.local.evidence.active===0;}
const stages=["selected","crypto-freeze-claimed","crypto-frozen","crypto-drain-claimed","crypto-drained",
 "transport-freeze-claimed","transport-frozen","transport-drain-claimed","both-drained","crypto-pause-claimed","crypto-paused","transport-pause-claimed","paused",
 "restore-transport","restore-transport-drain-claimed","restore-transport-thaw-claimed","restore-transport-open-claimed",
 "restore-crypto","restore-crypto-drain-claimed","restore-crypto-thaw-claimed","restore-crypto-open-claimed","restored","cancelled"];
const claimed=(phase)=>phase.includes("claimed");
const beforePause=phase=>["selected","crypto-freeze-claimed","crypto-frozen","crypto-drain-claimed","crypto-drained","transport-freeze-claimed",
 "transport-frozen","transport-drain-claimed","both-drained"].includes(phase);
function validPlan(p,now){
 return keys(p,["version","attemptId","createdAt","phase","identities","restoreEpochs","initialDemandRevision"])&&p.version===1&&match(p.attemptId,HEX)&&
  Number.isFinite(time(p.createdAt))&&time(p.createdAt)<=now+5000&&stages.includes(p.phase)&&keys(p.identities,roles)&&
  Object.values(p.identities).every(validIdentity)&&["serviceId","deploymentId","instanceId","releaseHash","manifestDigest","bootId"].every(k=>
   p.identities[roles[0]][k]!==p.identities[roles[1]][k])&&keys(p.restoreEpochs,roles)&&
  Object.entries(p.restoreEpochs).every(([role,e])=>e===null||e===p.attemptId&&e!==p.identities[role].epochId)&&match(p.initialDemandRevision,HASH);
}
const freezeKeys=["schema","role","attemptId","bootId","epochId","fromRevision","frozenRevision","kind","frozenAt"];
function validFreezeReceipt(v,p,role,now){
 const x=p.identities[role];
 return keys(v,freezeKeys)&&v.schema==="vault-work-freeze/v1"&&v.role===role&&v.attemptId===p.attemptId&&v.kind==="freeze"&&
  v.bootId===x.bootId&&v.epochId===x.epochId&&v.fromRevision===x.initialRevision&&v.frozenRevision===x.initialRevision+1&&
  Number.isFinite(time(v.frozenAt))&&time(v.frozenAt)>=time(p.createdAt)&&time(v.frozenAt)<=now+5000;
}
const thawKeys=["schema","role","attemptId","bootId","epochId","frozenRevision","newBootId","newEpochId","openedRevision","openedAt"];
function validThawReceipt(v,p,role,now){
 const x=p.identities[role];
 return keys(v,thawKeys)&&v.schema==="vault-work-reopen/v1"&&v.role===role&&v.attemptId===p.attemptId&&v.bootId===x.bootId&&
  v.epochId===x.epochId&&v.newBootId===x.bootId&&v.newEpochId===p.attemptId&&v.frozenRevision===x.initialRevision+1&&v.openedRevision===x.initialRevision+2&&
  Number.isFinite(time(v.openedAt))&&time(v.openedAt)>=time(p.createdAt)&&time(v.openedAt)<=now+5000;
}
const claimKeys=["version","role","attemptId","claimId","serviceId","deploymentId","instanceId","releaseHash","manifestDigest",
 "providerEpochHash","bootId","epochId","gateRevision","demandRevision","claimedAt"];
function validClaim(c,p,role,now){
 const x=p.identities[role];
 return keys(c,claimKeys)&&c.version===1&&c.role===role&&c.attemptId===p.attemptId&&match(c.claimId,HEX)&&
  ["serviceId","deploymentId","instanceId","releaseHash","manifestDigest","providerEpochHash","bootId","epochId"].every(k=>c[k]===x[k])&&
  c.gateRevision===x.initialRevision+1&&c.demandRevision===p.initialDemandRevision&&Number.isFinite(time(c.claimedAt))&&time(c.claimedAt)>=time(p.createdAt)&&time(c.claimedAt)<=now+5000;
}
const pauseKeys=["version","role","attemptId","claimId","serviceId","deploymentId","releaseHash","manifestDigest","oldInstanceId","oldEpochHash",
 "bootId","epochId","gateRevision","demandRevision","pausedAt","providerEpochHash","activeInstances","privateVerified","observedAt"];
function validPauseReceipt(r,c,now){
 return keys(r,pauseKeys)&&r.version===1&&
  ["role","attemptId","claimId","serviceId","deploymentId","releaseHash","manifestDigest","bootId","epochId","gateRevision","demandRevision"].every(k=>r[k]===c[k])&&
  r.oldInstanceId===c.instanceId&&r.oldEpochHash===c.providerEpochHash&&match(r.providerEpochHash,HASH)&&r.providerEpochHash!==c.providerEpochHash&&
  r.activeInstances===0&&r.privateVerified===true&&fresh(r.observedAt,now)&&Number.isFinite(time(r.pausedAt))&&time(r.pausedAt)>=time(c.claimedAt)&&
  time(r.pausedAt)<=time(r.observedAt)+5000;
}
// Every read and mutation is a dedicated adapter function, not a generic URL.
// Persisted plan/claim CAS and provider dispatch claim are separate; after a
// claimed phase only authenticated readback/reconciliation may advance it.
export async function advanceVaultIdle(io){
 if(io.enabled!==true)return OUT("disabled","vault-idle-disabled");
 const methods=["assertOwner","readPlan","writePlan","readDemand","readHistory","snapshot","newIdentity","freezeRole","readFreezeReceipt",
  "drainLocal","claimPause","readPauseClaim","observePause","dispatchPause","thawRole","readThawReceipt","openLocal","verifyRuntimeEpoch","confirmOwnerWake"];
 if(io.restoreSameBootSupported!==true||methods.some(name=>typeof io[name]!=="function"))return OUT("held","vault-idle-adapter-unverified");
 const now=()=>io.now?.()??Date.now();
 let row;
 try{
  await io.assertOwner();
  row=await io.readPlan();
  if(row&&(!(typeof row.etag==="string"&&row.etag)||!validPlan(row.value,now())))return OUT("held","vault-idle-plan-unverified");
  const persist=async(value)=>{
   if(!validPlan(value,now()))throw Error("vault-idle-plan-invalid");
   const prior=row;
   const saved=await io.writePlan(value,prior?{IfMatch:prior.etag}:{IfNoneMatch:"*"});
   row=await io.readPlan();
   if(!saved?.etag||!row||row.etag!==saved.etag||!same(row.value,value))throw Error("vault-idle-cas-unverified");
   return value;
  };
  const setPhase=(phase,extra={})=>persist({...row.value,...extra,phase});
  const readDemand=async()=>{
   const d=await io.readDemand();if(!validDemand(d,now()))throw Error("vault-demand-unverified");return d;
  };
  const readHistory=async()=>{
   const h=await io.readHistory();if(!validHistory(h,now()))throw Error("vault-history-unverified");return h;
  };
  const snapshots=async(role,paused=false)=>{
   const s=await io.snapshot(role);
   if(!keys(s,["provider","gate","local"])||!validProvider(s.provider,role,now())||!validGate(s.gate,role,now())||
    (paused?s.provider.state!=="paused"||s.local!==null:s.provider.state!=="healthy"||!validLocal(s.local,role,now())))throw Error("vault-role-snapshot-unverified");
   return s;
  };
  const both=async()=>({[roles[0]]:await snapshots(roles[0]),[roles[1]]:await snapshots(roles[1])});
  const demand=await readDemand();
  const h=await readHistory();
  if(demand.unresolvedOwnerDemand||!historyClear(h))return OUT("held","vault-unresolved-durable-work");
  if(!row||["restored","cancelled"].includes(row.value.phase)){
   if(demand.activeOwnerDemand||time(demand.idleSince)>now()-VAULT_IDLE_AFTER_MS)return OUT("waiting","vault-owner-demand-or-idle-window");
   const s=await both(),ids=Object.fromEntries(roles.map(r=>[r,snapshotIdentity(s[r])]));
   if(!roles.every(r=>validIdentity(ids[r])&&exactOpen(s[r],ids[r])&&allSettled(s[r])&&ids[r].epochId===ids[r].initialLocalIntent&&
      time(s[r].gate.gateUpdatedAt)<=now()-VAULT_IDLE_AFTER_MS&&
      (s[r].gate.lastWorkActivityAt===null||time(s[r].gate.lastWorkActivityAt)<=now()-VAULT_IDLE_AFTER_MS)))return OUT("waiting","vault-idle-proof-incomplete");
   const attemptId=await io.newIdentity();
   if(!match(attemptId,HEX)||Object.values(ids).some(x=>x.epochId===attemptId)||(row&&row.value.attemptId===attemptId))
    return OUT("held","vault-idle-identity-unverified");
   const plan={version:1,attemptId,createdAt:iso(now()),phase:"selected",identities:ids,restoreEpochs:Object.fromEntries(roles.map(r=>[r,null])),
    initialDemandRevision:demand.revision};
   await persist(plan);return OUT("progress","vault-idle-selected");
  }
  let p=row.value,phase=p.phase;
  const role=phase.startsWith("crypto")?roles[0]:phase.startsWith("transport")?roles[1]:null;
  const stillIdle=async()=>{
   await io.assertOwner();
   const d=await readDemand(),currentHistory=await readHistory();
   return !d.activeOwnerDemand&&!d.unresolvedOwnerDemand&&d.revision===p.initialDemandRevision&&historyClear(currentHistory)&&
    time(d.idleSince)<=now()-VAULT_IDLE_AFTER_MS;
  };
  const needRestore=demand.activeOwnerDemand||demand.revision!==p.initialDemandRevision;
  const freezeOwned=async r=>typeof io.readFreezeReceipt==="function"&&validFreezeReceipt(await io.readFreezeReceipt(r,p.attemptId),p,r,now());
  const thawOwned=async r=>typeof io.readThawReceipt==="function"&&validThawReceipt(await io.readThawReceipt(r,p.attemptId),p,r,now());
  const pausedProof=async r=>{
   if(!await freezeOwned(r))return null;
   const c=await io.readPauseClaim(r,p.attemptId);
   if(!validClaim(c,p,r,now()))return null;
   // This call is ONLY read or metadata reconciliation of an already consumed
   // pause delivery. The adapter must never execute a provider mutation here.
   const receipt=await io.observePause(r,c);
   if(!validPauseReceipt(receipt,c,now()))return null;
   const s=await snapshots(r,true),g=s.gate,pr=s.provider;
   return pr.serviceId===c.serviceId&&pr.deploymentId===c.deploymentId&&pr.releaseHash===c.releaseHash&&pr.manifestDigest===c.manifestDigest&&
    pr.epochHash===receipt.providerEpochHash&&time(pr.pausedAt)===time(receipt.pausedAt)&&g.bootId===c.bootId&&g.epochId===c.epochId&&
    g.revision===c.gateRevision&&g.freezeAttemptId===p.attemptId&&g.durablyDrained?receipt:null;
  };
  if(phase==="paused"){
   if(!needRestore){
    if(!await pausedProof(roles[0])||!await pausedProof(roles[1]))return OUT("held","vault-paused-proof-unavailable");
    return OUT("paused","vault-both-paused-verified");
   }
   // Only a separate exact owner wake/adoption receipt can close a completed
   // pause plan. This controller never resumes a provider service.
   if(typeof io.confirmOwnerWake!=="function")return OUT("owner-wake-required","vault-owner-wake-required");
   const w=await io.confirmOwnerWake(p.attemptId);
   if(!keys(w,["version","attemptId","requestId","state","observedAt","roles","noData","providerPauseSafe"])||w.version!==1||
    w.attemptId!==p.attemptId||!match(w.requestId,HEX)||w.state!=="ready"||!fresh(w.observedAt,now())||w.noData!==true||
    w.providerPauseSafe!==false||!keys(w.roles,roles))return OUT("owner-wake-required","vault-owner-wake-adoption-unverified");
   const s=await both();
   if(!roles.every(r=>{
     const x=w.roles[r],prior=p.identities[r],n=s[r],identity=snapshotIdentity(n);
     return keys(x,["serviceId","deploymentId","instanceId","releaseHash","manifestDigest","bootId","epochId"])&&
      Object.entries(x).every(([k,v])=>identity[k]===v)&&x.serviceId===prior.serviceId&&x.manifestDigest===prior.manifestDigest&&
      x.bootId!==prior.bootId&&x.epochId!==prior.epochId&&n.gate.gateState==="admitting"&&n.local.evidence.phase==="open"&&
      n.local.evidence.intent_id===x.epochId;
    }))return OUT("owner-wake-required","vault-owner-wake-adoption-unverified");
   await setPhase("restored");return OUT("restored","vault-owner-wake-adoption-verified");
  }
  // New demand before any provider claim cancels/rolls back only known stable
  // stages. A previously claimed local mutation must be reconciled first.
  if(needRestore&&beforePause(phase)&&!claimed(phase)){
   if(phase==="selected"){await setPhase("cancelled");return OUT("restored","vault-idle-cancelled");}
   await setPhase("restore-transport");return OUT("progress","vault-restore-selected");
  }
  if(needRestore&&!beforePause(phase)&&!phase.startsWith("restore")){
   // A new owner demand is not permission to dispatch another provider
   // action; however exact read-only pause reconciliation must remain possible.
   // This makes completed pair pauses distinguishable from an unknown POST.
   if(phase.endsWith("-pause-claimed")){
    const receipt=await pausedProof(role);
    if(!receipt)return OUT("held","vault-provider-pause-outcome-held");
    await setPhase(role===roles[0]?"crypto-paused":"paused");
   }
   return OUT("owner-wake-required","vault-pause-claim-held-for-owner-wake");
  }
  // Restore transport first. The runtime's exact local drain intent becomes
  // its new durable epoch. The local gate is closed while durable admission
  // is restored, then the same boot/intent is reopened and read back.
  if(phase.startsWith("restore-")){
   const r=phase.includes("transport")?roles[1]:roles[0],x=p.identities[r],s=await snapshots(r),g=s.gate,l=s.local.evidence;
   const name=r==="vault-transport"?"restore-transport":"restore-crypto";
   const next=r===roles[1]?"restore-crypto":"restored";
   if(phase===name&&exactOpen(s,x)){await setPhase(next);return OUT("progress","vault-role-was-never-frozen");}
   if((phase!==name+"-open-claimed"&&!allSettled(s))||s.provider.serviceId!==x.serviceId||s.provider.deploymentId!==x.deploymentId||
      s.provider.instanceId!==x.instanceId||s.provider.releaseHash!==x.releaseHash||s.provider.epochHash!==x.providerEpochHash||l.boot_id!==x.bootId)
    return OUT("held","vault-restore-identity-or-work-changed");
   if(phase===name){
    if(!exactFrozen(s,x,p.attemptId)||!await freezeOwned(r))return OUT("held","vault-restore-fence-ownership-unverified");
    // A freeze-only cancellation still needs the new local drain intent
    // before a new durable epoch may admit work.
    if(l.phase==="open"&&l.intent_id===x.initialLocalIntent){
     await setPhase(name+"-drain-claimed");try{await io.drainLocal(r,{boot_id:x.bootId,intent_id:p.attemptId});}catch{}
     return OUT("progress","vault-restore-drain-claimed");
    }
    if(!exactDrained(s,x,p.attemptId))return OUT("held","vault-restore-local-unverified");
   }else if(phase===name+"-drain-claimed"){
    if(!exactDrained(s,x,p.attemptId)||!await freezeOwned(r))return OUT("held","vault-restore-drain-outcome-held");
   }else if(phase===name+"-thaw-claimed"){
    const ep=p.restoreEpochs[r];
    if(g.gateState!=="admitting"||g.bootId!==x.bootId||g.epochId!==ep||g.revision!==x.initialRevision+2||
       l.phase!=="drain"||l.intent_id!==ep||!l.locally_drained||!await freezeOwned(r)||!await thawOwned(r))return OUT("held","vault-restore-thaw-outcome-held");
    await setPhase(name+"-open-claimed");
    try{await io.openLocal(r,{boot_id:x.bootId,intent_id:ep});}catch{}
    return OUT("progress","vault-restore-local-open-claimed");
   }else if(phase===name+"-open-claimed"){
    const ep=p.restoreEpochs[r];
    if(g.gateState!=="admitting"||g.bootId!==x.bootId||g.epochId!==ep||g.revision!==x.initialRevision+2||
       l.phase!=="open"||l.intent_id!==ep||!await freezeOwned(r)||!await thawOwned(r)||!await io.verifyRuntimeEpoch(r,x.bootId,ep))return OUT("held","vault-restore-open-outcome-held");
    await setPhase(next);return OUT(next==="restored"?"restored":"progress","vault-restore-role-verified");
   }
   const epoch=p.attemptId;
   await setPhase(name+"-thaw-claimed",{restoreEpochs:{...p.restoreEpochs,[r]:epoch}});
   try{await io.thawRole(r,{bootId:x.bootId,epochId:x.epochId,revision:x.initialRevision+1},{bootId:x.bootId,epochId:epoch},p.attemptId);}catch{}
   return OUT("progress","vault-restore-thaw-claimed");
  }
  // Claimed freeze/drain states are read-only reconciliation: no duplicate
  // control mutation after timeout, restart, or an unverified response.
  if(phase.endsWith("-freeze-claimed")){
   const s=await snapshots(role);if(!exactFrozen(s,p.identities[role],p.attemptId)||!await freezeOwned(role))return OUT("held","vault-freeze-outcome-held");
   await setPhase(role===roles[0]?"crypto-frozen":"transport-frozen");return OUT("progress","vault-freeze-verified");
  }
  if(phase.endsWith("-drain-claimed")){
   const s=await snapshots(role),x=p.identities[role];
   if(!exactFrozen(s,x,p.attemptId)||!await freezeOwned(role)||s.local.evidence.phase!=="drain"||s.local.evidence.intent_id!==p.attemptId)return OUT("held","vault-drain-outcome-held");
   if(!exactDrained(s,x,p.attemptId)||!allSettled(s))return OUT("waiting","vault-local-or-durable-work-active");
   await setPhase(role===roles[0]?"crypto-drained":"both-drained");return OUT("progress","vault-drain-verified");
  }
  if(phase==="selected"||phase==="crypto-drained"){
   const r=phase==="selected"?roles[0]:roles[1],x=p.identities[r],s=await both();
   if(!await stillIdle()||!roles.every(k=>allSettled(s[k]))||!exactOpen(s[r],x)||
    (r===roles[1]&&(!exactDrained(s[roles[0]],p.identities[roles[0]],p.attemptId)||!await freezeOwned(roles[0]))))return OUT("waiting","vault-freeze-precondition-held");
   if(typeof io.readFreezeReceipt!=="function")return OUT("held","vault-freeze-receipt-authority-unavailable");
   await setPhase(r===roles[0]?"crypto-freeze-claimed":"transport-freeze-claimed");
   try{await io.freezeRole(r,{bootId:x.bootId,epochId:x.epochId,revision:x.initialRevision},p.attemptId);}catch{}
   return OUT("progress","vault-freeze-claimed");
  }
  if(phase.endsWith("-frozen")){
   const s=await snapshots(role),x=p.identities[role];
   if(!await stillIdle()||!exactFrozen(s,x,p.attemptId)||!await freezeOwned(role)||!allSettled(s)||s.local.evidence.phase!=="open"||s.local.evidence.intent_id!==x.initialLocalIntent)
    return OUT("waiting","vault-drain-precondition-held");
   await setPhase(role===roles[0]?"crypto-drain-claimed":"transport-drain-claimed");
   try{await io.drainLocal(role,{boot_id:x.bootId,intent_id:p.attemptId});}catch{}
   return OUT("progress","vault-drain-claimed");
  }
  if(phase.endsWith("-pause-claimed")){
   const receipt=await pausedProof(role);if(!receipt)return OUT("held","vault-provider-pause-outcome-held");
   await setPhase(role===roles[0]?"crypto-paused":"paused");return OUT(role===roles[0]?"progress":"paused","vault-provider-pause-verified");
  }
  if(phase==="both-drained"||phase==="crypto-paused"){
   const r=phase==="both-drained"?roles[0]:roles[1],s=await snapshots(r),x=p.identities[r];
   if(!await stillIdle()||!exactDrained(s,x,p.attemptId)||!await freezeOwned(r))return OUT("waiting","vault-pause-precondition-held");
   if(r===roles[0]){
    const other=await snapshots(roles[1]);
    if((!exactDrained(other,p.identities[roles[1]],p.attemptId)||!await freezeOwned(roles[1])))return OUT("waiting","vault-both-drains-unverified");
   }else if(!await pausedProof(roles[0]))return OUT("held","vault-crypto-pause-unverified");
   // Persist claimed BEFORE asking SAGE for the one-use provider authority.
   // Crash before dispatch is intentionally held, never replayed.
   await setPhase(r===roles[0]?"crypto-pause-claimed":"transport-pause-claimed");
   const claimedRecord=await io.claimPause(r,{attemptId:p.attemptId,identity:x,gateRevision:x.initialRevision+1,demandRevision:p.initialDemandRevision});
   if(!keys(claimedRecord,["created","receipt"])||claimedRecord.created!==true||!validClaim(claimedRecord.receipt,p,r,now()))
    return OUT("held","vault-pause-claim-unverified");
   const claim=claimedRecord.receipt;
   const readback=await io.readPauseClaim(r,p.attemptId);
   if(!same(readback,claim)||!await stillIdle())return OUT("held","vault-pause-claim-or-demand-changed");
   const check=await snapshots(r);
   if(!exactDrained(check,x,p.attemptId)||!await freezeOwned(r))return OUT("held","vault-pause-drain-changed");
   if(r===roles[0]){
    const other=await snapshots(roles[1]);
    if((!exactDrained(other,p.identities[roles[1]],p.attemptId)||!await freezeOwned(roles[1])))return OUT("held","vault-both-drains-changed");
   }else if(!await pausedProof(roles[0]))return OUT("held","vault-crypto-pause-changed");
   // SAGE must independently CAS the one-use delivery and recheck current
   // exact role/demand/history/provider/custody proof at the POST boundary.
   if(!await stillIdle())return OUT("held","vault-pause-demand-changed");
   try{await io.dispatchPause(r,claim);}catch{}
   return OUT("progress","vault-provider-pause-claimed");
  }
  return OUT("held","vault-idle-state-unverified");
 }catch{return OUT("held","vault-idle-evidence-or-outcome-unverified");}
}
