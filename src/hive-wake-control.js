// A mailbox admits a request, not a provider mutation or application readiness.
// An unknown resume result retains its durable claim until exact readback.
const HEX=/^[a-f0-9]{32}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/;
const date=value=>typeof value==="string"&&ISO.test(value)?Date.parse(value):NaN;
const keys=(value,expected)=>!!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).sort().join(",")===expected.slice().sort().join(",");
const requestKeys=["version","service","requestId","requestedAt","expiresAt"];
const intentKeys=["version","service","serviceId","requestId","deploymentId","pausedAt","claimedAt","phase"];
export function validHiveWakeRequest(value,now=Date.now()){
  if(!keys(value,requestKeys)||value.version!==1||value.service!=="hive"||!HEX.test(value.requestId))return false;
  const requested=date(value.requestedAt),expires=date(value.expiresAt);
  return Number.isFinite(requested)&&Number.isFinite(expires)&&requested<=now+5000&&requested<expires&&expires-requested<=120000&&expires>now;
}
export function validHiveWakeIntent(value,serviceId){
  return keys(value,intentKeys)&&value.version===1&&value.service==="hive"&&value.serviceId===serviceId&&UUID.test(serviceId||"")&&
    HEX.test(value.requestId)&&UUID.test(value.deploymentId)&&Number.isFinite(date(value.pausedAt))&&Number.isFinite(date(value.claimedAt))&&
    ["resume_claimed","resume_observed"].includes(value.phase);
}
// Koyeb instance records identify the service-wide deployment with
// xyz_deployment_id. regional_deployment_id is a distinct regional object,
// never evidence of the active service deployment. Retain the historical
// deployment_id alias only when explicit, valid and non-conflicting.
function matchesActiveDeployment(instance,active){
  if(typeof active!=="string"||!UUID.test(active))return false;
  const current=Object.hasOwn(instance,"xyz_deployment_id"),legacy=Object.hasOwn(instance,"deployment_id");
  if(!current&&!legacy)return false;
  if(current&&(typeof instance.xyz_deployment_id!=="string"||!UUID.test(instance.xyz_deployment_id)||
    instance.xyz_deployment_id!==active))return false;
  if(legacy&&(typeof instance.deployment_id!=="string"||!UUID.test(instance.deployment_id)||
    instance.deployment_id!==active))return false;
  return true;
}
export function verifiedHiveProvider(service,reply,serviceId){
  if(!UUID.test(serviceId||"")||service?.id!==serviceId||!Array.isArray(reply?.instances)||reply.offset!==0||
     !Number.isInteger(reply.count)||reply.count!==reply.instances.length||reply.count>100)return {state:"unknown"};
  const statuses=new Set(["ALLOCATING","STARTING","HEALTHY","UNHEALTHY","STOPPING","SLEEPING"]);
  if(!reply.instances.every(i=>i.service_id===serviceId&&UUID.test(i.id||"")&&statuses.has(i.status))||
     new Set(reply.instances.map(i=>i.id)).size!==reply.instances.length)return {state:"unknown"};
  if(service.status==="HEALTHY"&&reply.instances.length===1&&reply.instances[0].status==="HEALTHY"&&
     matchesActiveDeployment(reply.instances[0],service.active_deployment_id))
    return {state:"healthy"};
  if(service.status==="HEALTHY"&&reply.instances.length===1&&reply.instances[0].status==="SLEEPING")return {state:"blocked",reason:"native-sleeping-private-wake-unproven"};
  if(service.status==="SLEEPING")return {state:"blocked",reason:"native-sleeping-private-wake-unproven"};
  if(["STARTING","RESUMING"].includes(service.status)&&reply.instances.length<=1)return {state:"starting"};
  if(service.status==="HEALTHY"&&reply.instances.length===1&&["ALLOCATING","STARTING"].includes(reply.instances[0].status))return {state:"starting"};
  if(service.status!=="PAUSED"||reply.instances.length!==0)return {state:"unknown"};
  const deploymentId=service.latest_deployment_id||service.active_deployment_id||"",paused=date(service.paused_at);
  if(!UUID.test(deploymentId)||!Number.isFinite(paused))return {state:"blocked",reason:"paused-epoch-unverified"};
  return {state:"paused",deploymentId,pausedAt:new Date(paused).toISOString()};
}
export async function advanceHiveWake(request,io){
  const now=()=>io.now?.()??Date.now();
  if(!validHiveWakeRequest(request,now()))return {state:"blocked",reason:"mailbox-invalid-or-expired"};
  await io.assertOwner();
  const intentRecord=await io.readIntent();
  if(intentRecord&&(!intentRecord.etag||!validHiveWakeIntent(intentRecord.value,io.serviceId)))throw Error("hive-wake-intent-unverified");
  const prior=intentRecord?.value;
  const current=await io.provider();
  const observed=verifiedHiveProvider(current.service,current.instances,io.serviceId);
  const condition=intentRecord?{IfMatch:intentRecord.etag}:{IfNoneMatch:"*"};
  if(observed.state==="healthy"){
    if(prior?.phase==="resume_claimed"){
      await io.writeIntent({...prior,phase:"resume_observed"},condition);
    }
    return {state:"healthy"};
  }
  if(observed.state!=="paused")return observed;
  // A stale paused epoch is never an invitation to replay even if the
  // mailbox has a different request ID or the first request expired.
  if(prior&&(prior.phase==="resume_claimed"||
    (prior.deploymentId===observed.deploymentId&&prior.pausedAt===observed.pausedAt)))return {state:"unknown",reason:"prior-resume-held"};
  if(!validHiveWakeRequest(request,now()))return {state:"blocked",reason:"mailbox-invalid-or-expired"};
  const next={version:1,service:"hive",serviceId:io.serviceId,requestId:request.requestId,
    deploymentId:observed.deploymentId,pausedAt:observed.pausedAt,claimedAt:new Date(now()).toISOString(),phase:"resume_claimed"};
  // The writer must conditionally commit and verify the exact durable claim.
  await io.writeIntent(next,condition);
  await io.assertOwner();
  // Verify the same paused epoch immediately before the only provider POST.
  const recheck=await io.provider();
  const stable=verifiedHiveProvider(recheck.service,recheck.instances,io.serviceId);
  if(stable.state!=="paused"||stable.deploymentId!==next.deploymentId||stable.pausedAt!==next.pausedAt||
     !validHiveWakeRequest(request,now()))return {state:"unknown",reason:"provider-epoch-changed-after-claim"};
  try{
    const admitted=await io.resume();
    if(admitted!==true)return {state:"unknown",reason:"provider-resume-unverified"};
  }catch{return {state:"unknown",reason:"provider-resume-unverified"};}
  // Do not claim starting just from the POST response.
  const after=await io.provider();
  const readback=verifiedHiveProvider(after.service,after.instances,io.serviceId);
  if(readback.state==="healthy"){
    const latest=await io.readIntent();
    if(latest?.etag&&validHiveWakeIntent(latest.value,io.serviceId)&&latest.value.requestId===next.requestId&&latest.value.phase==="resume_claimed")
      await io.writeIntent({...latest.value,phase:"resume_observed"},{IfMatch:latest.etag});
    return {state:"healthy"};
  }
  return readback.state==="starting"?{state:"starting"}:{state:"unknown",reason:"provider-resume-awaiting-readback"};
}
