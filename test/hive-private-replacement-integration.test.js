import test from "node:test";
import assert from "node:assert/strict";

test("actual MAST service resume verifies exact replacement private origin and provider identity",async()=>{
 const uuid=n=>String(n).repeat(8)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(4)+"-"+String(n).repeat(12);
 const service=uuid(1),owner=uuid(2),ownerInstance=uuid(3),deployment=uuid(4),instance=uuid(5);
 const previous={...process.env}, oldFetch=globalThis.fetch;
 const config={MAST_STATE_BACKEND:"r2",R2_BUCKET_META_SYSTEM:"metasystem",
  MAST_SAGE_RUNTIME_ENABLED:"true",MAST_SAGE_STATE_ENABLED:"true",
  MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online",MAST_SAGE_RUNTIME_TOKEN:"a".repeat(43),
  AIMS_PRIVATE_MESH:"true",AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",
  RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",
  HIVE_PRIVATE_MESH:"true",HIVE_PRIVATE_ROUTE:"replacement",HIVE_PRIVATE_REPLACEMENT_SERVICE_ID:service,HIVE_BASE_URL:"http://hive-private.liable-loreen.internal:8000",
  HIVE_HEALTH_URL:"http://hive-private.liable-loreen.internal:8000/livez",
  OPS_ALERT_WEBHOOK_URL:"http://hive-private.liable-loreen.internal:8000/v1/ops/events",
  HIVE_GUARDED_WAKE_ENABLED:"true",HIVE_POWER_CUSTODY_ENABLED:"true",HIVE_POWER_RELEASE_PROOF_ENABLED:"false",
  HIVE_POWER_ADOPTION_VERIFIED:"true",HIVE_POWER_APPROVED_DEPLOYMENT_ID:deployment,
  HIVE_POWER_APPROVED_RELEASE_HASH:"b".repeat(64),KOYEB_SERVICE_ID_HIVE:service,KOYEB_SERVICE_ID:owner,
  KOYEB_INSTANCE_ID:ownerInstance,KOYEB_TOKEN:"fixture-provider",HIVE_ADMIN_BEARER_TOKEN:"fixture-boot"};
 const calls=[];
 const release={serviceId:service,deploymentId:deployment,releaseHash:config.HIVE_POWER_APPROVED_RELEASE_HASH};
 let releaseReply=null;
 const bootId="c".repeat(32);
 let gate={ok:true,version:1,state:"observing",revision:0,bootId:null,deploymentId:null,
   instanceId:null,releaseHash:null,drainToken:null,pausedAt:null,activeSessions:0,pendingWork:0};
 try{
  Object.assign(process.env,config);
  delete process.env.MAST_STATE_OBJECT_KEY;delete process.env.MAST_OPERATOR_CONTROL_OBJECT_KEY;
  const tag='"'+"d".repeat(32)+'"';
  globalThis.fetch=async(raw,options={})=>{
    const url=new URL(raw),path=url.pathname,method=options.method||"GET";
    calls.push({url:raw,method});
    if(url.origin===config.HIVE_BASE_URL){
      assert.equal(method,"GET");assert.equal(options.headers.authorization,"Bearer "+config.HIVE_ADMIN_BEARER_TOKEN);
      if(path==="/v1/runtime/boot-custody")return Response.json({ok:true,version:1,bootId,
        workCustodyEnabled:true,paidAuthorityInactive:true});
      if(path==="/readyz")return Response.json({ok:true});
      throw Error("Unexpected native fixture path "+path);
    }
    assert.equal(url.origin,config.MAST_SAGE_EDGE_URL,"fixture denies all real network/provider paths");
    const prefix="/v1/egress/mast/runtime";
    assert.ok(path.startsWith(prefix));
    const lane=path.slice(prefix.length);
    if(lane==="/state/scheduler"){
      if(method==="PUT")return new Response(null,{headers:{"x-sage-state-result":"written",etag:tag}});
      return new Response("{}",{headers:{"x-sage-state-result":"read",etag:tag}});
    }
    if(lane==="/state/hive-wake")return new Response(null,{status:404,headers:{"x-sage-state-result":"missing"}});
    if(lane==="/hive-power/status")return Response.json(gate);
    if(lane==="/hive-power/release"){
      assert.equal(method,"GET");assert.equal(url.search,"");assert.equal(options.body,undefined);
      assert.equal(options.headers.get("authorization"),"Bearer "+config.MAST_SAGE_RUNTIME_TOKEN);
      assert.equal(options.headers.get("x-sage-upstream-authorization"),"Bearer "+config.KOYEB_TOKEN);
      return releaseReply?Response.json(releaseReply):new Response(null,{status:503});
    }
    if(lane==="/koyeb/v1/services/"+service)return Response.json({service:{id:service,status:"HEALTHY",
      active_deployment_id:deployment,latest_deployment_id:deployment}});
    if(lane==="/koyeb/v1/instances"){
      const id=url.searchParams.get("service_id");
      return Response.json({offset:0,count:1,instances:[{id:id===owner?ownerInstance:instance,service_id:id,
        xyz_deployment_id:deployment,status:"HEALTHY"}]});
    }
    throw Error("Unexpected fixture route "+lane);
  };
  const {requestServicePause,requestServiceResume}=await import("../src/scheduler.js");
  assert.equal((await requestServicePause("hive")).reason,"hive-session-drain-unverified");
  const actual=await requestServiceResume("hive");
  assert.equal(actual.ok,false);
  assert.equal(actual.reason,"hive-provider-release-proof-unavailable");
  assert.equal(calls.filter(c=>c.method==="POST").length,0);
  assert.ok(calls.some(c=>c.url.endsWith("/hive-power/status")));
  assert.ok(calls.some(c=>c.url.endsWith("/koyeb/v1/services/"+service)));
  assert.ok(!calls.some(c=>c.url.endsWith("/hive-power/release")),"default-off release proof cannot read");
  process.env.HIVE_POWER_RELEASE_PROOF_ENABLED="true";
  const unavailable=await requestServiceResume("hive");
  assert.equal(unavailable.reason,"hive-provider-release-proof-unavailable");
  releaseReply={...release,releaseHash:"e".repeat(64)};
  const mismatch=await requestServiceResume("hive");
  assert.equal(mismatch.reason,"hive-provider-release-proof-unavailable");
  releaseReply={...release,definition:{unexpected:"never exposed"}};
  const extra=await requestServiceResume("hive");
  assert.equal(extra.reason,"hive-provider-release-proof-unavailable");
  releaseReply=release;
  gate={...gate,state:"admitting",revision:1,bootId,deploymentId:deployment,instanceId:instance,
    releaseHash:release.releaseHash};
  const verified=await requestServiceResume("hive");
  assert.equal(verified.ok,true);
  assert.equal(verified.reason,"hive-custody-ready");
  assert.equal(calls.filter(c=>c.url.endsWith("/hive-power/release")).length,4);
  assert.equal(calls.filter(c=>c.method==="POST").length,0);
  assert.ok(calls.some(c=>c.url===config.HIVE_BASE_URL+"/v1/runtime/boot-custody"));
  assert.ok(!calls.some(c=>c.url.includes("http://hive.liable-loreen.internal:8000")||c.url.includes("liable-loreen-jonathanharris-57884580.koyeb.app")));
  assert.ok(calls.some(c=>c.url.endsWith("/readyz")));
  // Direct owner wake must never freeze a rollout even with all pins valid.
  process.env.HIVE_POWER_ROLLOUT_ENABLED="true";
  process.env.HIVE_POWER_ROLLOUT_ID="e".repeat(32);
  process.env.HIVE_POWER_ROLLOUT_PHASE="prepare";
  assert.equal((await requestServiceResume("hive")).reason,"hive-rollout-work-protected");
  assert.equal(calls.filter(c=>c.method==="POST").length,0);
  gate={...gate,state:"rollout_frozen",revision:2,drainToken:process.env.HIVE_POWER_ROLLOUT_ID};
  process.env.HIVE_POWER_ROLLOUT_PHASE="commit";
  assert.equal((await requestServiceResume("hive")).reason,"hive-rollout-work-or-wake-protected");
  assert.equal(calls.filter(c=>c.method==="POST").length,0);
  delete process.env.HIVE_POWER_ROLLOUT_ID;
  assert.equal((await requestServiceResume("hive")).reason,"hive-rollout-owner-intent-unverified");
  assert.equal(calls.filter(c=>c.method==="POST").length,0);
 }finally{
  globalThis.fetch=oldFetch;
  for(const key of Object.keys(process.env))if(!Object.hasOwn(previous,key))delete process.env[key];
  Object.assign(process.env,previous);
 }
});
