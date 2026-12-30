import {test} from "node:test";
import assert from "node:assert/strict";
import {GetObjectCommand,PutObjectCommand,DeleteObjectCommand} from "@aws-sdk/client-s3";
import {fetchThroughSage,createSageStateClient,sageStateConfigured,sageRuntimeConfigured,isSageExternal,isSingleDispatch,hivePowerControlRequest} from "../src/sage-egress.js";
const env={MAST_SAGE_RUNTIME_ENABLED:"true",MAST_SAGE_STATE_ENABLED:"true",MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online",MAST_SAGE_RUNTIME_TOKEN:"a".repeat(43),
 AIMS_PRIVATE_MESH:"true",AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",R2_BUCKET_META_SYSTEM:"metasystem",KOYEB_SERVICE_ID_RAMS:"11111111-1111-1111-1111-111111111111"};
test("selected gateway forwards exact target path, credentials only to SAGE and deterministic identity",async()=>{
 let calls=0;const token="Bearer "+"k".repeat(45);const url="https://app.koyeb.com/v1/services/"+env.KOYEB_SERVICE_ID_RAMS;
 const result=await fetchThroughSage(url,{headers:{authorization:token,cookie:"never","x-idempotency-key":"exact:slot"}},env,async(u,o)=>{
 calls++;assert.equal(u,env.MAST_SAGE_EDGE_URL+"/v1/egress/mast/runtime/koyeb/v1/services/"+env.KOYEB_SERVICE_ID_RAMS);
 assert.equal(o.headers.get("authorization"),"Bearer "+env.MAST_SAGE_RUNTIME_TOKEN);assert.equal(o.headers.get("x-sage-upstream-authorization"),token);assert.equal(o.headers.get("cookie"),null);
 assert.equal(o.headers.get("x-idempotency-key"),"exact:slot");assert.equal(o.redirect,"error");return Response.json({ok:true});});
 assert.equal(result.status,200);assert.equal(calls,1);assert.ok(isSageExternal(url,env));
});
test("native AIMS purge and RAMS remain direct private with original headers; unknown public target fails closed",async()=>{
 for(const [base,path] of [[env.AIMS_BASE_URL,"/cloudflare/purge"],[env.RAMS_BASE_URL,"/readyz"]]){
 await fetchThroughSage(base+path,{method:"POST",headers:{authorization:"Bearer internal","x-idempotency-key":"original"},body:"{}"},env,async(u,o)=>{
 assert.equal(u,base+path);assert.equal(o.headers.authorization,"Bearer internal");assert.equal(o.redirect,"error");return new Response(null,{status:200});});
 assert.equal(isSageExternal(base+path,env),false);}
 for(const url of ["https://example.com","https://sage.jonathan-harris.online/other","https://zeroth-kara-jonathanharris-3296ed37.koyeb.app/livez","http://external/livez"]){
 await assert.rejects(fetchThroughSage(url,{},env,()=>{throw Error("should-not-fetch")}),/sage-egress-target-denied/);}
 assert.equal(sageRuntimeConfigured({...env,MAST_SAGE_EDGE_URL:"https://example.com"}),false);
 assert.equal(sageRuntimeConfigured({...env,MAST_SAGE_RUNTIME_ENABLED:"false"}),false);
});
const root="state/mast/scheduler-state.json";
const params={Bucket:"metasystem",Key:root+"/rams-power-intent-v1.json"};
const tag='"'+"a".repeat(32)+'"';
test("R2 adapter preserves conditional operations and explicit protocol errors",async()=>{
 let n=0;const client=createSageStateClient(env,async(u,o)=>{
 n++;assert.ok(u.endsWith("/state/intent"));
 if(o.method==="GET")return new Response('{"intent":null}',{headers:{"x-sage-state-result":"read",etag:tag}});
 assert.equal(o.headers.get("if-match"),tag);assert.equal(o.body,"{}");return new Response(null,{headers:{"x-sage-state-result":"written",etag:tag}});});
 const r=await client.send(new GetObjectCommand(params));assert.equal(await r.Body.transformToString(),'{"intent":null}');assert.equal(r.ETag,tag);
 assert.equal((await client.send(new PutObjectCommand({...params,Body:"{}",IfMatch:tag}))).ETag,tag);assert.equal(n,2);
 const err=async(status,marker)=>createSageStateClient(env,async()=>new Response(null,{status,headers:marker?{"x-sage-state-result":marker}:{}}));
 await assert.rejects((await err(404,"missing")).send(new GetObjectCommand(params)),e=>e.name==="NoSuchKey"&&e.$metadata.httpStatusCode===404);
 await assert.rejects((await err(404)).send(new GetObjectCommand(params)),e=>e.name==="SageStateOutcomeUnverified"&&!e.$metadata);
 await assert.rejects((await err(412,"precondition")).send(new PutObjectCommand({...params,Body:"{}",IfMatch:tag})),e=>e.name==="PreconditionFailed");
 await assert.rejects((await err(502)).send(new PutObjectCommand({...params,Body:"{}",IfMatch:tag})),/SageStateOutcomeUnverified/);
 assert.equal(sageStateConfigured({...env,MAST_STATE_OBJECT_KEY:"other"}),false);
 await assert.rejects(client.send(new GetObjectCommand({Bucket:"other",Key:root})),/sage-state-bucket-denied/);
 await assert.rejects(client.send(new DeleteObjectCommand(params)),/sage-state-operation-denied/);
 await assert.rejects(client.send(new PutObjectCommand({Bucket:"metasystem",Key:root+"/rams-wake-request-v1.json",Body:"{}"})),/sage-state-key-denied/);
});
test("HIVE wake mailbox is read-only and the intent and receipt require exact conditional state routes",async()=>{
 const observed=[];
 const client=createSageStateClient(env,async(u,o)=>{
  observed.push([u,o.method,o.headers.get("if-match"),o.headers.get("if-none-match")]);
  return new Response(o.method==="GET"?"{}":null,{headers:{"x-sage-state-result":o.method==="GET"?"read":"written",etag:tag}});
 });
 const request={Bucket:"metasystem",Key:root+"/hive-wake-request-v1.json"};
 const intent={Bucket:"metasystem",Key:root+"/hive-wake-intent-v1.json"};
 const receipt={Bucket:"metasystem",Key:root+"/hive-wake-receipt-v1.json"};
 await client.send(new GetObjectCommand(request));
 await assert.rejects(client.send(new PutObjectCommand({...request,Body:"{}",IfNoneMatch:"*"})),/sage-state-key-denied/);
 await assert.rejects(client.send(new PutObjectCommand({...intent,Body:"{}"})),/sage-hive-wake-condition-required/);
 await assert.rejects(client.send(new PutObjectCommand({...receipt,Body:"{}",IfMatch:tag,IfNoneMatch:"*"})),/sage-hive-wake-condition-required/);
 await client.send(new PutObjectCommand({...intent,Body:"{}",IfNoneMatch:"*"}));
 await client.send(new PutObjectCommand({...receipt,Body:"{}",IfMatch:tag}));
 assert.deepEqual(observed.map(([url,method,match,none])=>[url.split("/state/")[1],method,match,none]),
  [["hive-wake","GET",null,null],["hive-wake-intent","PUT",null,"*"],["hive-wake-receipt","PUT",tag,null]]);
});
test("guarded HIVE cannot silently restore its public route if SAGE is disabled",async()=>{
 const disabled={...env,MAST_SAGE_RUNTIME_ENABLED:"false",HIVE_GUARDED_WAKE_ENABLED:"true"};
 await assert.rejects(fetchThroughSage("https://liable-loreen-jonathanharris-57884580.koyeb.app/readyz",{},disabled,()=>{throw Error("must-not-fetch");}),/guarded-hive-sage-required/);
});

test("selected HIVE native mesh confines origin, paths, credentials and single-dispatch semantics",async()=>{
 const origin="http://hive.liable-loreen.internal:8000";
 const selected={...env,HIVE_PRIVATE_MESH:"true",HIVE_BASE_URL:origin,HIVE_HEALTH_URL:origin+"/livez",OPS_ALERT_WEBHOOK_URL:origin+"/v1/ops/events"};
 assert.equal(sageRuntimeConfigured(selected),true);
 for(const [path,method] of [["/readyz","GET"],["/v1/runtime/readiness","GET"],["/v1/repositories/refresh-jobs/fixture","GET"],["/v1/monthly-review/generate","POST"],["/v1/ops/events","POST"]]){
   const auth="Bearer fixture";let sent=0;
   await fetchThroughSage(origin+path,{method,headers:{authorization:auth},...(method==="POST"?{body:"{}"}:{})},selected,async(u,o)=>{
    sent++;assert.equal(u,origin+path);assert.deepEqual(o.headers,{authorization:auth});assert.equal(o.redirect,"error");return Response.json({ok:true});
   });
   assert.equal(sent,1);assert.equal(isSageExternal(origin+path,selected),false);
   assert.equal(isSingleDispatch(origin+path,selected),true);
 }
 for(const [url,options] of [
  ["https://liable-loreen-jonathanharris-57884580.koyeb.app/readyz",{}],
  ["http://hive.liable-loreen.internal:8001/readyz",{}],
  [origin+"/v1/chat",{method:"POST",body:"{}"}],
  [origin+"/readyz",{method:"POST",body:"{}"}],
  [origin+"/readyz?x=1",{}],
  ["http://user@hive.liable-loreen.internal:8000/readyz",{}],
  [origin+"/readyz#forbidden",{}],
  [origin+"/readyz",{body:"{}"}],
 ]) await assert.rejects(fetchThroughSage(url,options,selected,()=>{throw Error("unexpected fetch")}),/denied/);
 for(const broken of [{HIVE_BASE_URL:"https://public.example"},{HIVE_HEALTH_URL:"https://public.example/livez"},{OPS_ALERT_WEBHOOK_URL:"https://public.example/v1/ops/events"},{MAST_SAGE_RUNTIME_ENABLED:"false"},{MAST_SAGE_STATE_ENABLED:"false"}])
  assert.equal(sageRuntimeConfigured({...selected,...broken}),false);
 await assert.rejects(fetchThroughSage(origin+"/readyz",{},env,()=>{throw Error("unexpected fetch")}),/not-selected/);
 let calls=0;
 await assert.rejects(fetchThroughSage(origin+"/v1/ops/events",{method:"POST",body:"{}"},selected,async()=>{calls++;throw Error("uncertain outcome");}),/uncertain outcome/);
 assert.equal(calls,1);
});

test("HIVE guarded power uses only fixed SAGE control and authenticated private boot routes",async()=>{
 const origin="http://hive.liable-loreen.internal:8000";
 const selected={...env,HIVE_PRIVATE_MESH:"true",HIVE_BASE_URL:origin,HIVE_HEALTH_URL:origin+"/livez",
   OPS_ALERT_WEBHOOK_URL:origin+"/v1/ops/events",HIVE_POWER_CUSTODY_ENABLED:"true",HIVE_POWER_RELEASE_PROOF_ENABLED:"true",HIVE_GUARDED_WAKE_ENABLED:"true",
   KOYEB_SERVICE_ID_HIVE:"22222222-2222-2222-2222-222222222222",KOYEB_TOKEN:"fixture-provider-credential"};
 const calls=[];
 const fixture=async(url,options)=>{calls.push({url,options});return Response.json({ok:true});};
 const payload={revision:1,bootId:"a".repeat(32),deploymentId:"33333333-3333-3333-3333-333333333333",
   instanceId:"44444444-4444-4444-4444-444444444444",releaseHash:"b".repeat(64),drainToken:"c".repeat(32)};
 await hivePowerControlRequest("status",null,selected,fixture);
 await hivePowerControlRequest("release",null,selected,fixture);
 await hivePowerControlRequest("freeze",payload,selected,fixture);
 await hivePowerControlRequest("pause",payload,selected,fixture);
 await hivePowerControlRequest("resume",{...payload,pausedAt:"2026-12-29T12:00:00.000Z"},selected,fixture);
 assert.deepEqual(calls.map(c=>c.url),["status","release","freeze","pause","resume"].map(a=>selected.MAST_SAGE_EDGE_URL+"/v1/egress/mast/runtime/hive-power/"+a));
 assert.equal(calls[0].options.method,"GET");
 assert.equal(calls[0].options.body,undefined);
 for(const c of calls)assert.equal(c.options.headers.get("authorization"),"Bearer "+selected.MAST_SAGE_RUNTIME_TOKEN);
 assert.equal(calls[0].options.headers.get("x-sage-upstream-authorization"),null);
 assert.equal(calls[1].options.method,"GET");
 assert.equal(calls[1].options.body,undefined);
 assert.equal(calls[1].options.headers.get("content-type"),null);
 assert.equal(calls[1].options.headers.get("x-sage-upstream-authorization"),"Bearer "+selected.KOYEB_TOKEN);
 assert.equal(calls[2].options.headers.get("x-sage-upstream-authorization"),null);
 for(const c of calls.slice(3))assert.equal(c.options.headers.get("x-sage-upstream-authorization"),"Bearer "+selected.KOYEB_TOKEN);
 assert.deepEqual(JSON.parse(calls[3].options.body),payload);
 await fetchThroughSage(origin+"/v1/runtime/boot-custody",{headers:{authorization:"Bearer fixture-boot"}},selected,fixture);
 assert.equal(calls.at(-1).url,origin+"/v1/runtime/boot-custody");
 for(const broken of [{HIVE_POWER_CUSTODY_ENABLED:"false"},{HIVE_GUARDED_WAKE_ENABLED:"false"},
  {HIVE_PRIVATE_MESH:"false"},{MAST_SAGE_RUNTIME_ENABLED:"false"},{MAST_SAGE_STATE_ENABLED:"false"}]){
   await assert.rejects(hivePowerControlRequest("status",null,{...selected,...broken},fixture),/hive-power-sage-required/);
 }
 await assert.rejects(hivePowerControlRequest("../koyeb",{},selected,fixture),/denied/);
 await assert.rejects(hivePowerControlRequest("status",{},selected,fixture),/denied/);
 await assert.rejects(hivePowerControlRequest("release",{deploymentId:payload.deploymentId},selected,fixture),/denied/);
 await assert.rejects(hivePowerControlRequest("release?deploymentId="+payload.deploymentId,null,selected,fixture),/denied/);
 await assert.rejects(hivePowerControlRequest("release",null,{...selected,HIVE_POWER_RELEASE_PROOF_ENABLED:"false"},fixture),/not-selected/);
 await assert.rejects(hivePowerControlRequest("release",null,{...selected,KOYEB_TOKEN:""},fixture),/token-unverified/);
 await assert.rejects(fetchThroughSage(origin+"/v1/runtime/boot-custody?x=1",{},selected,fixture),/denied/);
 await assert.rejects(fetchThroughSage(origin+"/v1/runtime/boot-custody",{method:"POST",body:"{}"},selected,fixture),/denied/);
 await assert.rejects(fetchThroughSage(origin+"/v1/runtime/boot-custody",{}, {...selected,HIVE_POWER_CUSTODY_ENABLED:"false"},fixture),/denied/);
 for(const action of ["pause","resume"]){
   const old="https://app.koyeb.com/v1/services/"+selected.KOYEB_SERVICE_ID_HIVE+"/"+action;
   await assert.rejects(fetchThroughSage(old,{method:"POST"},selected,fixture),/legacy-mutation-denied/);
   await assert.rejects(fetchThroughSage(old,{method:"POST"},{...selected,MAST_SAGE_RUNTIME_ENABLED:"false"},fixture),/legacy-mutation-denied/);
 }
 let lost=0;
 await assert.rejects(hivePowerControlRequest("pause",payload,selected,async()=>{lost++;throw Error("unknown");}),/unknown/);
 assert.equal(lost,1);assert.equal(calls.length,6);
});

test("rollout adapter permits only the explicit owner phase, exact token and fixed SAGE route",async()=>{
 const origin="http://hive.liable-loreen.internal:8000",id="a".repeat(32);
 const selected={...env,HIVE_PRIVATE_MESH:"true",HIVE_BASE_URL:origin,HIVE_HEALTH_URL:origin+"/livez",
   OPS_ALERT_WEBHOOK_URL:origin+"/v1/ops/events",HIVE_POWER_CUSTODY_ENABLED:"true",
   HIVE_POWER_RELEASE_PROOF_ENABLED:"true",HIVE_GUARDED_WAKE_ENABLED:"true",
   HIVE_POWER_ROLLOUT_ENABLED:"true",HIVE_POWER_ROLLOUT_ID:id,
   KOYEB_SERVICE_ID_HIVE:"22222222-2222-2222-2222-222222222222",KOYEB_TOKEN:"fixture-provider-credential"};
 const payload={revision:1,bootId:"b".repeat(32),deploymentId:"33333333-3333-3333-3333-333333333333",
   instanceId:"44444444-4444-4444-4444-444444444444",releaseHash:"b".repeat(64),drainToken:id};
 const actual=[];
 const fake=async(url,options)=>{actual.push({url,options});return Response.json({ok:true});};
 for(const phase of ["prepare","commit","cancel","rebind"]){
   const current={...selected,HIVE_POWER_ROLLOUT_PHASE:phase};
   const body=phase==="rebind"?{...payload,newBootId:"c".repeat(32),newInstanceId:"55555555-5555-5555-5555-555555555555",
     newDeploymentId:"66666666-6666-6666-6666-666666666666",newReleaseHash:"c".repeat(64)}:payload;
   await hivePowerControlRequest(phase+"-rollout",body,current,fake);
   const {url,options}=actual.at(-1);
   assert.equal(url,selected.MAST_SAGE_EDGE_URL+"/v1/egress/mast/runtime/hive-power/"+phase+"-rollout");
   assert.equal(options.method,"POST");assert.equal(options.redirect,"error");
   assert.equal(options.headers.get("x-sage-upstream-authorization"),"Bearer "+selected.KOYEB_TOKEN);
   assert.deepEqual(JSON.parse(options.body),body);
   await assert.rejects(hivePowerControlRequest(phase+"-rollout",{...body,drainToken:"d".repeat(32)},current,fake),/intent-unverified/);
   await assert.rejects(hivePowerControlRequest(phase+"-rollout",body,{...current,HIVE_POWER_ROLLOUT_ENABLED:"false"},fake),/intent-unverified/);
   await assert.rejects(hivePowerControlRequest(phase+"-rollout",body,{...current,HIVE_POWER_RELEASE_PROOF_ENABLED:"false"},fake),/intent-unverified/);
   await assert.rejects(hivePowerControlRequest("pause",body,current,fake),/regular-power-denied/);
   await assert.rejects(hivePowerControlRequest("resume",body,current,fake),/regular-power-denied/);
 }
 await assert.rejects(hivePowerControlRequest("commit-rollout",payload,{...selected,HIVE_POWER_ROLLOUT_PHASE:"prepare"},fake),/intent-unverified/);
 const invalid={...selected,HIVE_POWER_ROLLOUT_ENABLED:"typo",HIVE_POWER_ROLLOUT_ID:"",HIVE_POWER_ROLLOUT_PHASE:""};
 await assert.rejects(hivePowerControlRequest("pause",payload,invalid,fake),/regular-power-denied/);
 assert.equal(actual.length,4);
 const old="https://app.koyeb.com/v1/services/"+selected.KOYEB_SERVICE_ID_HIVE+"/resume";
 await assert.rejects(fetchThroughSage(old,{method:"POST"},{...selected,HIVE_POWER_CUSTODY_ENABLED:"false"},fake),/legacy-mutation-denied/);
 await assert.rejects(fetchThroughSage(old,{method:"POST"},{...invalid,HIVE_POWER_CUSTODY_ENABLED:"false"},fake),/legacy-mutation-denied/);
});

test("immutable resume adapter is narrowly scoped, default-off and denied during rollout",async()=>{
 const origin="http://hive.liable-loreen.internal:8000";
 const selected={...env,HIVE_PRIVATE_MESH:"true",HIVE_BASE_URL:origin,HIVE_HEALTH_URL:origin+"/livez",OPS_ALERT_WEBHOOK_URL:origin+"/v1/ops/events",HIVE_POWER_CUSTODY_ENABLED:"true",
  HIVE_POWER_RELEASE_PROOF_ENABLED:"true",HIVE_GUARDED_WAKE_ENABLED:"true",HIVE_POWER_AUTO_RESUME_REBIND_ENABLED:"true",
  KOYEB_SERVICE_ID_HIVE:"22222222-2222-2222-2222-222222222222",KOYEB_TOKEN:"fixture-provider-credential"};
 const body={revision:1,drainToken:"a".repeat(32)};
 const calls=[],fake=async(url,options)=>{calls.push({url,options});return Response.json({ok:true});};
 await hivePowerControlRequest("auto-resume-proof",null,selected,fake);
 await hivePowerControlRequest("auto-resume-rebind",body,selected,fake);
 assert.deepEqual(calls.map(x=>[x.url,x.options.method]),["auto-resume-proof","auto-resume-rebind"].map((a,i)=>[selected.MAST_SAGE_EDGE_URL+"/v1/egress/mast/runtime/hive-power/"+a,i?"POST":"GET"]));
 assert.ok(calls.every(x=>x.options.headers.get("x-sage-upstream-authorization")==="Bearer "+selected.KOYEB_TOKEN&&x.options.redirect==="error"));
 await assert.rejects(hivePowerControlRequest("auto-resume-proof",body,selected,fake),/request-denied/);
 await assert.rejects(hivePowerControlRequest("auto-resume-rebind",null,selected,fake),/request-denied/);
 for(const flag of [{HIVE_POWER_AUTO_RESUME_REBIND_ENABLED:"false"},{HIVE_POWER_RELEASE_PROOF_ENABLED:"false"},{HIVE_POWER_ROLLOUT_ENABLED:"true"}]){
  await assert.rejects(hivePowerControlRequest("auto-resume-proof",null,{...selected,...flag},fake),/not-selected/);
 }
 assert.equal(calls.length,2);
});
