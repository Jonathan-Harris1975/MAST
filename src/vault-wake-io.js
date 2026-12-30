// Existing MAST-only provider identity and exact fixed private Vault routes.
// New readiness identities are independent of ciphertext/approval credentials.
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { soleHealthyInstance } from "./rams-power-ledger.js";
import { vaultRoleReleaseRequest } from "./sage-egress.js";
import { VAULT_ROLES, VAULT_WAKE_ROOT, vaultWakeKeys, validVaultWakeRequest, validVaultWakeReceipt } from "./vault-wake-control.js";
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TOKEN=/^[A-Za-z0-9_-]{43,86}$/;
const ORIGINS={
  "vault-transport":"http://hive-vault-transport.hive-vault.internal:8000",
  "vault-crypto":"http://hive-vault-crypto.hive-vault.internal:8000",
};
const STATUS=["ALLOCATING","STARTING","HEALTHY","UNHEALTHY","STOPPING","SLEEPING"];
const sameRequest=(a,b)=>a&&b&&["version","service","actor","requestId","requestedAt","expiresAt"].every(k=>a[k]===b[k]);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const condition=record=>record?{IfMatch:record.etag}:{IfNoneMatch:"*"};
export const vaultWakeEnabled=(env=process.env)=>env.MAST_VAULT_WAKE_ENABLED==="true";

export function createVaultWakeIO({env=process.env,client,bucket,stateKey,providerFetch,privateFetch=fetch,roleFetch=fetch,now=Date.now,authorizeMutation,adoptBoot,verifyAdoptedBoot}){
  if(!vaultWakeEnabled(env)||env.MAST_VAULT_PRIVATE_READINESS_VERIFIED!=="true"||
      env.MAST_SAGE_STATE_ENABLED!=="true"||env.MAST_SAGE_RUNTIME_ENABLED!=="true"||
      bucket!=="metasystem"||stateKey!==VAULT_WAKE_ROOT||!client||typeof providerFetch!=="function")
    throw Error("vault-controller-unconfigured");
  const ids={"vault-transport":env.MAST_KOYEB_VAULT_TRANSPORT_ID,"vault-crypto":env.MAST_KOYEB_VAULT_CRYPTO_ID};
  const ownerId=env.KOYEB_SERVICE_ID,ownerInstance=env.KOYEB_INSTANCE_ID,providerToken=env.KOYEB_TOKEN;
  if(![...Object.values(ids),ownerId,ownerInstance].every(x=>UUID.test(x||""))||
      new Set([...Object.values(ids),ownerId,ownerInstance]).size!==4||!providerToken||
      Object.values(ids).some(x=>[env.KOYEB_SERVICE_ID_AIMS,env.KOYEB_SERVICE_ID_RAMS,env.KOYEB_SERVICE_ID_HIVE].includes(x)))
    throw Error("vault-identity-unverified");
  const immutableRelease=env.MAST_VAULT_IMMUTABLE_WAKE_ENABLED==="true";
  const idleSelected=env.MAST_VAULT_IDLE_ENABLED==="true";
  if(idleSelected&&(!immutableRelease||typeof authorizeMutation!=="function"||typeof adoptBoot!=="function"||typeof verifyAdoptedBoot!=="function"))
    throw Error("vault-idle-wake-permit-unconfigured");
  const permit=async(request,action)=>{if(idleSelected&&await authorizeMutation(request,action)!==true)throw Error("vault-idle-wake-permit-held");};
  const manifestDigests={"vault-transport":env.MAST_VAULT_TRANSPORT_MANIFEST_DIGEST,"vault-crypto":env.MAST_VAULT_CRYPTO_MANIFEST_DIGEST};
  if(immutableRelease&&(!Object.values(manifestDigests).every(x=>/^sha256:[a-f0-9]{64}$/.test(x||""))||
    new Set(Object.values(manifestDigests)).size!==2))throw Error("vault-role-release-pins-unverified");
  const tokens={"vault-transport":env.MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN,"vault-crypto":env.MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN};
  if(!Object.values(tokens).every(x=>TOKEN.test(x||""))||tokens["vault-transport"]===tokens["vault-crypto"]||
    Object.values(tokens).some(token=>Object.entries(env).some(([key,value])=>
      !["MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN","MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN"].includes(key)&&
      /TOKEN|KEY|SECRET|PASSWORD/.test(key)&&value===token)))throw Error("vault-lifecycle-identity-unverified");
  const roleCheck=role=>{if(!VAULT_ROLES.includes(role))throw Error("vault-role-invalid");};
  const read=async key=>{
    try{
      const packet=await client.send(new GetObjectCommand({Bucket:bucket,Key:key}));
      if(!packet?.ETag)throw Error("vault-etag-missing");
      const raw=await packet.Body.transformToString();
      if(Buffer.byteLength(raw)>4096)throw Error("vault-record-too-large");
      return {etag:packet.ETag,value:JSON.parse(raw)};
    }catch(e){if(e?.name==="NoSuchKey"||e?.$metadata?.httpStatusCode===404)return null;throw e;}
  };
  const api=(url,method="GET",requestId)=>providerFetch(url,{method,redirect:"error",
    headers:{authorization:"Bearer "+providerToken,...(requestId?{"x-sage-vault-wake-request-id":requestId}:{})},
    signal:AbortSignal.timeout(5000)},5000);
  const instances=async id=>{
    const u=new URL("https://app.koyeb.com/v1/instances");
    u.searchParams.set("service_id",id);u.searchParams.set("limit","100");u.searchParams.set("offset","0");
    for(const status of STATUS)u.searchParams.append("statuses",status);
    const response=await api(u.href);
    if(!response.ok)throw Error("vault-provider-instances-unverified");
    return response.json();
  };
  const assertOwner=async()=>{if(!soleHealthyInstance(await instances(ownerId),ownerId,ownerInstance))throw Error("vault-owner-not-exclusive");};
  const write=async(key,value,cas)=>{
    await assertOwner();
    const saved=await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:JSON.stringify(value),
      ContentType:"application/json",CacheControl:"no-store",...cas}));
    if(!saved?.ETag)throw Error("vault-cas-unverified");
    const checked=await read(key);
    if(!checked||checked.etag!==saved.ETag||!same(checked.value,value))throw Error("vault-write-readback-unverified");
  };
  const mailbox=async()=>{
    const active=await read(vaultWakeKeys.active);
    if(!active||!validVaultWakeRequest(active.value,now()))return null;
    const record=await read(vaultWakeKeys.request(active.value.requestId));
    if(!record||!validVaultWakeRequest(record.value,now())||!sameRequest(active.value,record.value))
      throw Error("vault-mailbox-unverified");
    return {active,record,request:record.value};
  };
  let pinned=null;
  const assertCurrent=async request=>{
    if(!pinned||!sameRequest(pinned.request,request))throw Error("vault-request-not-pinned");
    const newest=await mailbox();
    if(!newest||newest.active.etag!==pinned.active.etag||newest.record.etag!==pinned.record.etag||
      !sameRequest(newest.request,request))throw Error("vault-request-changed");
  };
  const privateCall=async(role,path,method="GET",body)=>{
    roleCheck(role);
    if(!(method==="GET"&&path==="/admin/lifecycle"&&body===undefined||
      method==="GET"&&role==="vault-transport"&&/^\/admin\/lifecycle\/pair-proof\/[0-9a-f]{32}$/.test(path)&&body===undefined||
      method==="POST"&&path==="/admin/lifecycle/open"&&body||
      method==="POST"&&role==="vault-crypto"&&path==="/admin/lifecycle/pair-readiness"&&body))
      throw Error("vault-private-route-denied");
    // No general HTTP option, no Internet host, no redirect. Only pinned
    // Koyeb private service names under the separately accepted mesh.
    const response=await privateFetch(ORIGINS[role]+path,{method,redirect:"error",signal:AbortSignal.timeout(5000),
      headers:{authorization:"Bearer "+tokens[role],accept:"application/json",...(body?{"content-type":"application/json"}:{})},
      ...(body?{body:JSON.stringify(body)}:{})});
    if(!response.ok)return null;
    if(!(response.headers.get("content-type")||"").startsWith("application/json")||response.headers.has("location"))
      throw Error("vault-private-receipt-invalid");
    const length=response.headers.get("content-length");
    if(length!==null&&(!/^[0-9]{1,4}$/.test(length)||Number(length)>4096))
      throw Error("vault-private-receipt-too-large");
    const reader=response.body?.getReader();
    if(!reader)throw Error("vault-private-receipt-missing");
    const chunks=[];let total=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;if(total>4096){await reader.cancel();throw Error("vault-private-receipt-too-large");}
      chunks.push(Buffer.from(value));
    }}finally{reader.releaseLock();}
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  return {
    now,serviceIds:ids,assertOwner,assertCurrent,immutableRelease,durableAdoption:idleSelected,
    async adoptBoot(role,request,identity,localEvidence){
      if(!idleSelected)throw Error("vault-idle-adoption-disabled");
      roleCheck(role);await assertCurrent(request);await assertOwner();await permit(request,"adopt");
      return adoptBoot(role,request,identity,localEvidence);
    },
    async verifyAdoptedBoot(role,request,identity,epochId){
      if(!idleSelected)return false;
      roleCheck(role);await assertCurrent(request);await assertOwner();await permit(request,"open");
      return verifyAdoptedBoot(role,identity,epochId);
    },
    async readRequest(){pinned=await mailbox();return pinned?.request??null;},
    readReceipt:request=>read(vaultWakeKeys.receipt(request.requestId)),
    async writeReceipt(request,value,prior){
      await assertCurrent(request);
      if(!validVaultWakeReceipt(value,request,now()))throw Error("vault-pair-receipt-invalid");
      await permit(request,value.state==="ready"?"ready":"receipt");
      await write(vaultWakeKeys.receipt(request.requestId),value,condition(prior));
    },
    readIntent:role=>read(vaultWakeKeys.intent(role)),
    async writeIntent(role,value,cas){await assertCurrent(pinned.request);await permit(pinned.request,"intent");await write(vaultWakeKeys.intent(role),value,cas);},
    async recordServiceReceipt(role,request,identity,phase){
      await assertCurrent(request);
      const key=vaultWakeKeys.serviceReceipt(request.requestId,role),prior=await read(key);
      if(prior&&(!same(prior.value.identity,identity)||prior.value.service!==role||prior.value.requestId!==request.requestId))
        throw Error("vault-service-receipt-identity-changed");
      if(prior?.value.phase==="open"&&phase!=="open")throw Error("vault-service-admission-regression");
      const receipt={version:1,service:role,requestId:request.requestId,observedAt:new Date(now()).toISOString(),
        phase,identity,providerPauseSafe:false};
      await permit(request,phase==="open"?"open-service-receipt":"service-receipt");
      await write(key,receipt,condition(prior));
    },
    async provider(role){
      roleCheck(role);
      const id=ids[role],r=await api("https://app.koyeb.com/v1/services/"+id);
      if(!r.ok)throw Error("vault-provider-unverified");
      const payload=await r.json();
      return {service:payload.service,instances:await instances(id)};
    },
    async resume(role,request){
      roleCheck(role);await assertCurrent(request);await assertOwner();await permit(request,"resume");
      if(immutableRelease)return (await vaultRoleReleaseRequest(role,"resume",request.requestId,env,roleFetch)).ok;
      return (await api("https://app.koyeb.com/v1/services/"+ids[role]+"/resume","POST",request.requestId)).ok;
    },
    async verifyRelease(role,request,identity,claim=null){
      roleCheck(role);await assertCurrent(request);await assertOwner();
      if(!immutableRelease||claim&&claim.requestId!==request.requestId)return false;
      try{
        const response=await vaultRoleReleaseRequest(role,claim?"successor":"healthy",request.requestId,env,roleFetch);
        if(response.status!==200||!response.headers.get("content-type")?.startsWith("application/json")||!response.body)return false;
        const reader=response.body.getReader();let n=0;const chunks=[];
        try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>4096)return false;chunks.push(Buffer.from(value));}}
        finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
        const proof=JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const fields=["version","role","serviceId","requestId","deploymentId","releaseHash","manifestDigest","providerInstanceId","providerPauseSafe",
          ...(claim?["oldDeploymentId"]:[])];
        return proof&&Object.keys(proof).length===fields.length&&fields.every(k=>Object.hasOwn(proof,k))&&proof.version===1&&
          proof.role===role&&proof.serviceId===ids[role]&&proof.requestId===request.requestId&&proof.deploymentId===identity.deploymentId&&
          proof.providerInstanceId===identity.instanceId&&proof.manifestDigest===manifestDigests[role]&&/^[a-f0-9]{64}$/.test(proof.releaseHash||"")&&
          proof.providerPauseSafe===false&&(!claim||proof.oldDeploymentId===claim.deploymentId);
      }catch{return false;}
    },
    local:role=>privateCall(role,"/admin/lifecycle"),
    // Future exact crypto→transport authenticated no-data proof contract.
    // The staged runtime guard does NOT implement it yet; a missing or malformed
    // response cannot permit open/ready. A separate acceptance gate is required.
    async provePair(request,identities){await permit(request,"pair-proof");return privateCall("vault-crypto","/admin/lifecycle/pair-readiness","POST",{
      requestId:request.requestId,transportBootId:identities.transport.bootId,cryptoBootId:identities.crypto.bootId});},
    verifyTransportProof:(_request,_identities,proof)=>privateCall("vault-transport","/admin/lifecycle/pair-proof/"+proof.proofId),
    async open(role,body){
      await assertCurrent(pinned.request);await assertOwner();await permit(pinned.request,"open");
      const reply=await privateCall(role,"/admin/lifecycle/open","POST",body);
      return reply?.schema==="vault-lifecycle/v1"&&reply.service===role&&reply.boot_id===body.boot_id&&
        reply.intent_id===body.intent_id&&reply.admission==="open"&&reply.provider_pause_safe===false;
    },
  };
}
