import test from "node:test";
import assert from "node:assert/strict";
import {GetObjectCommand,PutObjectCommand} from "@aws-sdk/client-s3";
import {advanceVaultWake,validVaultWakeRequest,validVaultWakeReceipt,vaultWakeKeys,VAULT_WAKE_ROOT} from "../src/vault-wake-control.js";
import {createVaultWakeIO,vaultWakeEnabled} from "../src/vault-wake-io.js";
import {createSageStateClient,fetchThroughSage,vaultRoleReleaseRequest} from "../src/sage-egress.js";
const now=Date.parse("2026-12-29T07:45:00.000Z");
const uuid=n=>String(n).repeat(8)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(12);
const roles=["vault-transport","vault-crypto"];
const ids={[roles[0]]:uuid(1),[roles[1]]:uuid(2)};
const deployments={[roles[0]]:uuid(3),[roles[1]]:uuid(4)};
const instances={[roles[0]]:uuid(5),[roles[1]]:uuid(6)};
const boots={[roles[0]]:"a".repeat(32),[roles[1]]:"b".repeat(32)};
const request=(over={})=>({version:1,service:"vault-pair",actor:"hive-owner",requestId:"c".repeat(32),
  requestedAt:new Date(now).toISOString(),expiresAt:new Date(now+300000).toISOString(),...over});
function provider(role,status="HEALTHY",over={}){
  return {service:{id:ids[role],name:"hive-"+role,status,active_deployment_id:deployments[role],latest_deployment_id:deployments[role],
    paused_at:new Date(now-10000).toISOString(),...over},
    instances:{offset:0,count:status==="PAUSED"?0:1,
      instances:status==="PAUSED"?[]:[{id:instances[role],service_id:ids[role],deployment_id:deployments[role],status:status==="HEALTHY"?"HEALTHY":"STARTING"}]}};
}
function local(role,phase="boot_closed",intent=null,over={}){
  return {schema:"vault-lifecycle/v1",service:role,boot_id:boots[role],intent_id:intent,configured:true,
    admission:phase==="open"?"open":"closed",active:0,phase,locally_drained:phase==="drain",
    provider_pause_safe:false,cross_service_ready:false,...over};
}
function fake({states={},locals={},intents={},resumeResult=true,proof=null,transportProof=true,cas=false,changeAt=null}={}){
  const trace=[],reads={},records={...intents},current={...locals};
  let owner=0,asserts=0,revision=0;
  const io={serviceIds:ids,now:()=>now,
    async assertCurrent(){if(++asserts===changeAt)throw Error("pointer-changed");},
    async assertOwner(){owner++;},
    async readIntent(role){return records[role]??null;},
    async writeIntent(role,value,condition){
      trace.push("intent:"+role+":"+value.phase);
      assert.deepEqual(condition,records[role]?{IfMatch:records[role].etag}:{IfNoneMatch:"*"});
      if(cas)throw Error("CAS failed");
      records[role]={etag:'"'+(++revision)+'"',value};
    },
    async provider(role){trace.push("provider:"+role);reads[role]=(reads[role]??0)+1;
      const values=states[role]??[provider(role)];return values[Math.min(reads[role]-1,values.length-1)];},
    async resume(role){trace.push("resume:"+role);
      if(resumeResult instanceof Error)throw resumeResult;
      return resumeResult;},
    async local(role){trace.push("local:"+role);return current[role]??local(role);},
    async recordServiceReceipt(role,req,identity,phase){trace.push("receipt:"+role+":"+phase);assert.equal(identity.bootId,boots[role]);},
    async provePair(req,identities){trace.push("proof");assert.equal(identities.transport.bootId,boots[roles[0]]);
      return proof===false?null:proof??{schema:"vault-private-readiness/v1",requestId:req.requestId,
        transportBootId:boots[roles[0]],cryptoBootId:boots[roles[1]],proofId:"d".repeat(32),
        checkedAt:new Date(now).toISOString(),authenticated:true,noData:true};},
    async verifyTransportProof(req,identities,proof){trace.push("transport-proof");
      return transportProof?{schema:"vault-private-readiness-transport/v1",requestId:req.requestId,
        transportBootId:identities.transport.bootId,cryptoBootId:identities.crypto.bootId,
        ...proof,authenticated:true,noData:true}:null;},
    async open(role,body){trace.push("open:"+role);assert.equal(body.boot_id,boots[role]);
      current[role]=local(role,"open",body.intent_id);return true;},
  };
  return {io,trace,records,get owner(){return owner;}};
}
test("exact owner mailbox and expiry; no scheduled or arbitrary service",async()=>{
  for(const over of [{actor:"other"},{service:"vault-crypto"},{requestId:"invalid"},{extra:1},
    {expiresAt:new Date(now+300001).toISOString()},{expiresAt:new Date(now-1).toISOString()}]){
    const f=fake();assert.equal(validVaultWakeRequest(request(over),now),false);
    assert.equal((await advanceVaultWake(request(over),f.io)).state,"blocked");assert.equal(f.trace.length,0);
  }
});
test("transport first: configured private local receipt before considering crypto; no configured-only ready",async()=>{
  const f=fake({states:{[roles[0]]:[provider(roles[0],"PAUSED"),provider(roles[0],"PAUSED"),provider(roles[0],"RESUMING")]}});
  const pending=await advanceVaultWake(request(),f.io);
  assert.equal(pending.state,"starting");
  assert.equal(f.trace.filter(x=>x.startsWith("resume")).length,1);
  assert.ok(f.trace.indexOf("intent:vault-transport:resume_claimed")<f.trace.indexOf("resume:vault-transport"));
  assert.ok(f.trace.every(x=>!x.includes("vault-crypto")));
  const noProof=fake({proof:false});
  const blocked=await advanceVaultWake(request(),noProof.io);
  assert.equal(blocked.reason,"vault-private-pair-proof-unverified");
  assert.equal(blocked.providerPauseSafe,false);
  assert.equal(noProof.trace.some(x=>x.startsWith("open:")),false);
  assert.ok(noProof.trace.indexOf("receipt:vault-transport:configured")<noProof.trace.indexOf("provider:vault-crypto"));
});
test("uncertain resume survives attempt change and never retries any paused epoch",async()=>{
  const f=fake({states:{[roles[0]]:[provider(roles[0],"PAUSED")]},resumeResult:new Error("lost")});
  assert.equal((await advanceVaultWake(request(),f.io)).reason,"vault-resume-unverified");
  assert.equal(f.trace.filter(x=>x.startsWith("resume")).length,1);
  const next=fake({states:{[roles[0]]:[provider(roles[0],"PAUSED",{paused_at:new Date(now-1000).toISOString()})]},intents:f.records});
  assert.equal((await advanceVaultWake(request({requestId:"e".repeat(32)}),next.io)).reason,"vault-prior-resume-held");
  assert.equal(next.trace.some(x=>x.startsWith("resume")),false);
});
test("CAS failure, provider mismatch, and missing local auth cannot reach crypto power",async()=>{
  const cas=fake({states:{[roles[0]]:[provider(roles[0],"PAUSED")]},cas:true});
  await assert.rejects(advanceVaultWake(request(),cas.io),/CAS failed/);
  assert.equal(cas.trace.some(x=>x.startsWith("resume")),false);
  const wrong=fake({states:{[roles[0]]:[provider(roles[0],"HEALTHY",{name:"other"})]}});
  assert.equal((await advanceVaultWake(request(),wrong.io)).state,"blocked");
  const localWrong=fake({locals:{[roles[0]]:local(roles[0],"boot_closed",null,{configured:false})}});
  assert.equal((await advanceVaultWake(request(),localWrong.io)).reason,"vault-private-local-unverified");
  assert.ok(localWrong.trace.every(x=>!x.includes("vault-crypto")));
});
test("fresh exact proof and post-open readback required; provider pause never safe",async()=>{
  const f=fake();
  const ready=await advanceVaultWake(request(),f.io);
  assert.equal(ready.state,"ready");assert.equal(ready.providerPauseSafe,false);
  assert.equal(validVaultWakeReceipt(ready,request(),now),true);
  assert.ok(f.trace.indexOf("proof")<f.trace.indexOf("transport-proof"));
  assert.ok(f.trace.indexOf("transport-proof")<f.trace.indexOf("open:vault-transport"));
  const unavailable=fake({transportProof:false});
  assert.equal((await advanceVaultWake(request(),unavailable.io)).reason,"vault-private-pair-proof-unverified");
  assert.equal(unavailable.trace.some(x=>x.startsWith("open")),false);
  assert.ok(f.trace.indexOf("open:vault-transport")<f.trace.indexOf("open:vault-crypto"));
  assert.equal(f.trace.filter(x=>x.startsWith("resume")).length,0);
  for(const bad of [
    {schema:"vault-private-readiness/v1",requestId:request().requestId,transportBootId:"f".repeat(32),cryptoBootId:boots[roles[1]],
      proofId:"d".repeat(32),checkedAt:new Date(now).toISOString(),authenticated:true,noData:true},
    {schema:"vault-private-readiness/v1",requestId:request().requestId,transportBootId:boots[roles[0]],cryptoBootId:boots[roles[1]],
      proofId:"d".repeat(32),checkedAt:new Date(now-60001).toISOString(),authenticated:true,noData:true},
  ]){
    const badProof=fake({proof:bad});assert.equal((await advanceVaultWake(request(),badProof.io)).state,"blocked");
    assert.equal(badProof.trace.some(x=>x.startsWith("open")),false);
  }
});
const env={MAST_VAULT_WAKE_ENABLED:"true",MAST_VAULT_PRIVATE_READINESS_VERIFIED:"true",
  MAST_SAGE_RUNTIME_ENABLED:"true",MAST_SAGE_STATE_ENABLED:"true",MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online",
  MAST_SAGE_RUNTIME_TOKEN:"x".repeat(43),AIMS_PRIVATE_MESH:"true",AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",
  RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",R2_BUCKET_META_SYSTEM:"metasystem",
  MAST_KOYEB_VAULT_TRANSPORT_ID:ids[roles[0]],MAST_KOYEB_VAULT_CRYPTO_ID:ids[roles[1]],
  KOYEB_SERVICE_ID:uuid(7),KOYEB_INSTANCE_ID:uuid(8),KOYEB_TOKEN:"provider-fixture",
  MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN:"t".repeat(43),MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN:"c".repeat(43)};
test("adapter default-off, exact token/ID separation and fixed private network only",async()=>{
  const base={env,client:{send(){throw Error("no state call");}},bucket:"metasystem",stateKey:VAULT_WAKE_ROOT,
    providerFetch(){throw Error("no provider call");},privateFetch:async(url,opts)=>{
      assert.equal(url,"http://hive-vault-transport.hive-vault.internal:8000/admin/lifecycle");
      assert.equal(opts.headers.authorization,"Bearer "+env.MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN);
      assert.equal(opts.redirect,"error");return Response.json(local(roles[0]));
    },now:()=>now};
  assert.equal(vaultWakeEnabled({}),false);
  for(const override of [{MAST_VAULT_WAKE_ENABLED:"false"},{MAST_VAULT_PRIVATE_READINESS_VERIFIED:"false"},
    {MAST_KOYEB_VAULT_TRANSPORT_ID:ids[roles[1]]},{MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN:env.MAST_SAGE_RUNTIME_TOKEN}]){
    assert.throws(()=>createVaultWakeIO({...base,env:{...env,...override}}),/vault-/);
  }
  const io=createVaultWakeIO(base);
  assert.equal((await io.local(roles[0])).configured,true);
  await assert.rejects(io.local("hive"),/vault-role-invalid/);
  await assert.rejects(io.resume("other",request()),/vault-role-invalid/);
});
test("SAGE exact mailbox read-only; role intent and receipt conditional; resume header fixed scope",async()=>{
  const calls=[],tag='"'+'a'.repeat(32)+'"';
  const client=createSageStateClient(env,async(u,o)=>{
    calls.push([u,o.method]);return new Response(o.method==="GET"?"{}":null,{headers:{"etag":tag,"x-sage-state-result":o.method==="GET"?"read":"written"}});
  });
  const key=K=>({Bucket:"metasystem",Key:K});
  await client.send(new GetObjectCommand(key(vaultWakeKeys.active)));
  await client.send(new GetObjectCommand(key(vaultWakeKeys.request(request().requestId))));
  for(const k of [vaultWakeKeys.active,vaultWakeKeys.request(request().requestId)])
    await assert.rejects(client.send(new PutObjectCommand({...key(k),Body:"{}",IfNoneMatch:"*"})),/key-denied/);
  for(const k of [vaultWakeKeys.receipt(request().requestId),vaultWakeKeys.intent(roles[0]),vaultWakeKeys.serviceReceipt(request().requestId,roles[1])]){
    await assert.rejects(client.send(new PutObjectCommand({...key(k),Body:"{}"})),/condition-required/);
    await client.send(new PutObjectCommand({...key(k),Body:"{}",IfNoneMatch:"*"}));
  }
  assert.ok(calls.some(([u])=>u.endsWith("/service-receipt/vault-crypto")));
  await assert.rejects(createSageStateClient({...env,MAST_VAULT_WAKE_ENABLED:"false"},()=>{throw Error("must not send");})
    .send(new GetObjectCommand(key(vaultWakeKeys.active))),/key-denied/);
  const resume="https://app.koyeb.com/v1/services/"+ids[roles[0]]+"/resume";
  await assert.rejects(fetchThroughSage(resume,{method:"POST"},env,()=>{throw Error("must not send");}),/request-id-required/);
  await fetchThroughSage(resume,{method:"POST",headers:{"x-sage-vault-wake-request-id":request().requestId}},env,async(u,o)=>{
    assert.equal(o.headers.get("x-sage-vault-wake-request-id"),request().requestId);
    assert.ok(u.endsWith("/resume"));return Response.json({ok:true});
  });
});
test("actual IO path claims both exact paused epochs and transport-first provider calls with durable readback",async()=>{
  const req=request(),objects=new Map([
    [vaultWakeKeys.active,{etag:'"active"',value:req}],
    [vaultWakeKeys.request(req.requestId),{etag:'"request"',value:req}],
  ]);
  let seq=0;
  const state={[roles[0]]:"PAUSED",[roles[1]]:"PAUSED"};
  const localState={[roles[0]]:local(roles[0]),[roles[1]]:local(roles[1])};
  const trace=[];
  const client={async send(command){
    const input=command.input,key=input.Key,prior=objects.get(key);
    if(command instanceof GetObjectCommand){
      if(!prior)throw Object.assign(Error("missing"),{name:"NoSuchKey"});
      return {ETag:prior.etag,Body:{transformToString:async()=>JSON.stringify(prior.value)}};
    }
    assert.ok(command instanceof PutObjectCommand);
    assert.equal(input.Bucket,"metasystem");
    assert.deepEqual(prior?{IfMatch:input.IfMatch}:{IfNoneMatch:input.IfNoneMatch},
      prior?{IfMatch:prior.etag}:{IfNoneMatch:"*"});
    const value=JSON.parse(input.Body),etag='"'+(++seq)+'"';
    objects.set(key,{etag,value});trace.push("write:"+key.split("/").at(-1)+":"+String(value.phase??value.state));
    return {ETag:etag};
  }};
  const providerFetch=async (url,opts)=>{
    const u=new URL(url),id=u.pathname.split("/")[3],role=roles.find(r=>ids[r]===id||ids[r]===u.searchParams.get("service_id"));
    assert.equal(u.origin,"https://app.koyeb.com");
    assert.equal(opts.headers.authorization,"Bearer "+env.KOYEB_TOKEN);
    if(u.pathname==="/v1/instances"&&u.searchParams.get("service_id")===env.KOYEB_SERVICE_ID)
      return Response.json({offset:0,count:1,instances:[{id:env.KOYEB_INSTANCE_ID,service_id:env.KOYEB_SERVICE_ID,status:"HEALTHY"}]});
    assert.ok(role);
    if(u.pathname==="/v1/instances")return Response.json(provider(role,state[role]).instances);
    if(u.pathname.endsWith("/resume")){
      assert.equal(opts.method,"POST");
      assert.equal(opts.headers["x-sage-vault-wake-request-id"],req.requestId);
      assert.equal(objects.get(vaultWakeKeys.intent(role)).value.phase,"resume_claimed");
      if(role===roles[1])assert.ok(objects.has(vaultWakeKeys.serviceReceipt(req.requestId,roles[0])));
      trace.push("resume:"+role);state[role]="HEALTHY";return Response.json({ok:true});
    }
    assert.equal(opts.method,"GET");return Response.json({service:provider(role,state[role]).service});
  };
  const privateFetch=async(url,opts)=>{
    const role=roles.find(r=>url.startsWith("http://hive-"+r+".hive-vault.internal:8000/"));
    assert.ok(role);assert.equal(opts.redirect,"error");
    const token=role===roles[0]?env.MAST_VAULT_TRANSPORT_LIFECYCLE_TOKEN:env.MAST_VAULT_CRYPTO_LIFECYCLE_TOKEN;
    assert.equal(opts.headers.authorization,"Bearer "+token);
    if(url.endsWith("/pair-readiness")){
      assert.equal(role,roles[1]);assert.equal(opts.method,"POST");
      assert.deepEqual(JSON.parse(opts.body),{requestId:req.requestId,transportBootId:boots[roles[0]],cryptoBootId:boots[roles[1]]});
      trace.push("pair-proof");return Response.json({schema:"vault-private-readiness/v1",requestId:req.requestId,
        transportBootId:boots[roles[0]],cryptoBootId:boots[roles[1]],proofId:"d".repeat(32),checkedAt:new Date(now).toISOString(),
        authenticated:true,noData:true});
    }
    if(url.includes("/pair-proof/")){
      assert.equal(role,roles[0]);assert.equal(opts.method,"GET");
      assert.ok(url.endsWith("/pair-proof/"+"d".repeat(32)));
      trace.push("transport-proof");
      return Response.json({schema:"vault-private-readiness-transport/v1",requestId:req.requestId,
        transportBootId:boots[roles[0]],cryptoBootId:boots[roles[1]],proofId:"d".repeat(32),
        checkedAt:new Date(now).toISOString(),authenticated:true,noData:true});
    }
    if(url.endsWith("/open")){
      const body=JSON.parse(opts.body);assert.deepEqual(body,{boot_id:boots[role],intent_id:req.requestId});
      localState[role]=local(role,"open",body.intent_id);trace.push("open:"+role);
    }else assert.ok(url.endsWith("/admin/lifecycle"));
    return Response.json(localState[role]);
  };
  const io=createVaultWakeIO({env,client,bucket:"metasystem",stateKey:VAULT_WAKE_ROOT,providerFetch,privateFetch,now:()=>now});
  assert.deepEqual(await io.readRequest(),req);
  const ready=await advanceVaultWake(req,io);
  assert.equal(ready.state,"ready");await io.writeReceipt(req,ready,null);
  assert.equal(objects.get(vaultWakeKeys.receipt(req.requestId)).value.state,"ready");
  assert.deepEqual(trace.filter(x=>x.startsWith("resume:")),["resume:vault-transport","resume:vault-crypto"]);
  assert.equal(objects.get(vaultWakeKeys.intent(roles[0])).value.phase,"resume_observed");
  assert.equal(objects.get(vaultWakeKeys.intent(roles[1])).value.phase,"resume_observed");
  assert.equal(objects.get(vaultWakeKeys.serviceReceipt(req.requestId,roles[0])).value.phase,"open");
  assert.equal(objects.get(vaultWakeKeys.serviceReceipt(req.requestId,roles[1])).value.phase,"open");
  assert.ok(trace.indexOf("pair-proof")<trace.indexOf("open:vault-transport"));
  const previous=await io.readReceipt(req);
  assert.equal(previous.value.providerPauseSafe,false);
  assert.equal((await advanceVaultWake(req,io)).state,"ready");
  assert.deepEqual(trace.filter(x=>x.startsWith("resume:")),["resume:vault-transport","resume:vault-crypto"]);
  // Changed pointer disarms further work; no retry on the old identity.
  objects.set(vaultWakeKeys.active,{etag:'"changed"',value:request({requestId:"e".repeat(32)})});
  await assert.rejects(io.assertCurrent(req),/vault-mailbox-unverified|vault-request-changed/);
});

test("Vault pair shares authoritative deployment proof and still requires exact private readiness",async()=>{
 const actual=role=>{
  const value=provider(role);
  delete value.instances.instances[0].deployment_id;
  Object.assign(value.instances.instances[0],{xyz_deployment_id:deployments[role],regional_deployment_id:uuid(9)});
  return value;
 };
 const states=Object.fromEntries(roles.map(role=>[role,[actual(role)]]));
 const good=fake({states});
 const ready=await advanceVaultWake(request(),good.io);
 assert.equal(ready.state,"ready");assert.equal(ready.providerPauseSafe,false);
 assert.equal(ready.transport.deploymentId,deployments[roles[0]]);
 assert.equal(ready.crypto.deploymentId,deployments[roles[1]]);
 assert.ok(good.trace.includes("transport-proof"));assert.ok(good.trace.every(x=>!x.startsWith("resume")));
 const noProof=fake({states,proof:false});
 assert.equal((await advanceVaultWake(request(),noProof.io)).reason,"vault-private-pair-proof-unverified");
 assert.ok(noProof.trace.every(x=>!x.startsWith("open")));
 const conflicting=actual(roles[0]);
 conflicting.instances.instances[0].deployment_id=uuid(9);
 const held=fake({states:{[roles[0]]:[conflicting]}});
 assert.equal((await advanceVaultWake(request(),held.io)).reason,"vault-provider-unverified");
 assert.ok(held.trace.every(x=>!x.startsWith("resume")&&!x.startsWith("open")&&!x.includes("vault-crypto")));
});

test("immutable controller accepts new role deployment only after exact authenticated proof; never replays resume",async()=>{
 const role=roles[0],next=uuid(9),successor=provider(role,"HEALTHY",{active_deployment_id:next,latest_deployment_id:next});
 successor.instances.instances[0].deployment_id=next;
 const states={[role]:[provider(role,"PAUSED"),provider(role,"PAUSED"),successor]};
 const noProof=fake({states});noProof.io.immutableRelease=true;noProof.io.verifyRelease=async()=>false;
 assert.equal((await advanceVaultWake(request(),noProof.io)).reason,"vault-provider-epoch-changed");
 assert.equal(noProof.records[role].value.phase,"resume_claimed");assert.deepEqual(noProof.trace.filter(x=>x.startsWith("resume:")),["resume:"+role]);
 assert.ok(noProof.trace.every(x=>!x.includes(roles[1])));
 const replay=fake({states:{[role]:[successor]},intents:noProof.records});replay.io.immutableRelease=true;
 replay.io.verifyRelease=async(r,_req,identity,claim)=>{replay.trace.push("release:"+r);
  if(r===role){assert.equal(identity.deploymentId,next);assert.equal(claim.deploymentId,deployments[role]);}
  return true;};
 assert.equal((await advanceVaultWake(request(),replay.io)).state,"ready");
 assert.equal(replay.records[role].value.phase,"resume_observed");
 assert.ok(replay.trace.every(x=>!x.startsWith("resume:")));
 assert.ok(replay.trace.indexOf("release:"+role)<replay.trace.indexOf("intent:"+role+":resume_observed"));
 assert.ok(replay.trace.indexOf("receipt:"+role+":configured")<replay.trace.indexOf("provider:"+roles[1]));
 const legacy=fake({states});assert.equal((await advanceVaultWake(request(),legacy.io)).reason,"vault-provider-epoch-changed");
});
test("immutable already-healthy role requires release proof, never reaches crypto on hold",async()=>{
 const f=fake();f.io.immutableRelease=true;f.io.verifyRelease=async()=>false;
 assert.equal((await advanceVaultWake(request(),f.io)).reason,"vault-provider-unverified");
 assert.ok(f.trace.every(x=>!x.includes(roles[1])&&!x.startsWith("resume:")&&!x.startsWith("open:")));
});
test("selected role egress fixed method/identity and legacy resume forbidden before network",async()=>{
 const selected={...env,MAST_VAULT_IMMUTABLE_WAKE_ENABLED:"true",KOYEB_TOKEN:"p".repeat(43)};
 let count=0;
 for(const action of ["healthy","resume","successor"]){
  const response=await vaultRoleReleaseRequest(roles[0],action,request().requestId,selected,async(url,opts)=>{
    count++;assert.ok(url.endsWith("/vault-role-release/"+roles[0]+"/"+action));
    assert.equal(opts.method,action==="healthy"?"GET":"POST");
    assert.equal(opts.headers.authorization,"Bearer "+selected.MAST_SAGE_RUNTIME_TOKEN);
    assert.equal(opts.headers["x-sage-upstream-authorization"],"Bearer "+selected.KOYEB_TOKEN);
    assert.equal(opts.headers["x-sage-vault-wake-request-id"],request().requestId);
    assert.equal(opts.redirect,"error");assert.equal(opts.body,undefined);return Response.json({ok:true});
  });assert.equal(response.status,200);
 }
 for(const [role,action,config] of [["hive","resume",selected],[roles[0],"pause",selected],[roles[0],"resume",env]]){
  await assert.rejects(vaultRoleReleaseRequest(role,action,request().requestId,config,()=>{throw Error("must-not-fetch");}),/vault-immutable-wake-unconfigured/);
 }
 const old="https://app.koyeb.com/v1/services/"+ids[roles[0]]+"/resume";
 await assert.rejects(fetchThroughSage(old,{method:"POST",headers:{"x-sage-vault-wake-request-id":request().requestId}},selected,()=>{throw Error("must-not-fetch");}),/vault-immutable-wake-required/);
 assert.equal(count,3);
});
test("immutable IO separately pins two distinct role digests, unchanged legacy defaults",()=>{
 const args={client:{send(){throw Error("no state");}},bucket:"metasystem",stateKey:VAULT_WAKE_ROOT,providerFetch(){throw Error("no provider");},now:()=>now};
 assert.equal(createVaultWakeIO({...args,env}).immutableRelease,false);
 assert.throws(()=>createVaultWakeIO({...args,env:{...env,MAST_VAULT_IMMUTABLE_WAKE_ENABLED:"true"}}),/vault-role-release-pins-unverified/);
 const digest="sha256:"+"a".repeat(64);
 assert.throws(()=>createVaultWakeIO({...args,env:{...env,MAST_VAULT_IMMUTABLE_WAKE_ENABLED:"true",
  MAST_VAULT_TRANSPORT_MANIFEST_DIGEST:digest,MAST_VAULT_CRYPTO_MANIFEST_DIGEST:digest}}),/vault-role-release-pins-unverified/);
 assert.equal(createVaultWakeIO({...args,env:{...env,MAST_VAULT_IMMUTABLE_WAKE_ENABLED:"true",
  MAST_VAULT_TRANSPORT_MANIFEST_DIGEST:digest,MAST_VAULT_CRYPTO_MANIFEST_DIGEST:"sha256:"+"b".repeat(64)}}).immutableRelease,true);
});

test("durable new-boot custody adoption completes BOTH roles before any local open, epoch not owner request",async()=>{
 const f=fake(),epochs={[roles[0]]:"1".repeat(32),[roles[1]]:"2".repeat(32)};
 f.io.durableAdoption=true;f.io.adoptBoot=async(role,req,identity,local)=>{f.trace.push("adopt:"+role);assert.equal(local.phase,"boot_closed");return {epochId:epochs[role]};};
 f.io.verifyAdoptedBoot=async(role,req,identity,epoch)=>{f.trace.push("gate:"+role);assert.equal(epoch,epochs[role]);return true;};
 const old=f.io.open;f.io.open=async(role,body)=>{assert.equal(body.intent_id,epochs[role]);return old(role,body);};
 assert.equal((await advanceVaultWake(request(),f.io)).state,"ready");assert.ok(f.trace.indexOf("transport-proof")<f.trace.indexOf("adopt:"+roles[0]));
 assert.ok(f.trace.indexOf("adopt:"+roles[1])<f.trace.indexOf("open:"+roles[0]));
 const held=fake();held.io.durableAdoption=true;held.io.adoptBoot=async role=>role===roles[0]?{epochId:epochs[role]}:null;held.io.verifyAdoptedBoot=async()=>true;
 assert.equal((await advanceVaultWake(request(),held.io)).state,"unknown");assert.equal(held.trace.some(x=>x.startsWith("open:")),false);
});
