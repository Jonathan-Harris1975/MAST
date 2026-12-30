import test from "node:test";
import assert from "node:assert/strict";
import {hiveBaseUrl,hiveUrl,hiveHealthUrl,hiveOpsAlertUrl,PRIVATE_HIVE_ORIGIN,PRIVATE_HIVE_REPLACEMENT_ORIGIN} from "../src/service-origins.js";
import {fetchThroughSage,sageRuntimeConfigured,isSageExternal,isSingleDispatch,hivePowerControlRequest} from "../src/sage-egress.js";

const oldId="11111111-1111-1111-1111-111111111111", newId="22222222-2222-2222-2222-222222222222";
const common={MAST_SAGE_RUNTIME_ENABLED:"true",MAST_SAGE_STATE_ENABLED:"true",MAST_SAGE_EDGE_URL:"https://sage.jonathan-harris.online",MAST_SAGE_RUNTIME_TOKEN:"a".repeat(43),
 AIMS_PRIVATE_MESH:"true",AIMS_BASE_URL:"http://aims.zeroth-kara.internal:3000",RAMS_PRIVATE_MESH:"true",RAMS_BASE_URL:"http://rams.static-helaina.internal:8000",R2_BUCKET_META_SYSTEM:"metasystem",
 HIVE_PRIVATE_MESH:"true",HIVE_GUARDED_WAKE_ENABLED:"true",HIVE_POWER_CUSTODY_ENABLED:"true",HIVE_POWER_RELEASE_PROOF_ENABLED:"true",KOYEB_TOKEN:"fixture-provider"};
const native=(origin,service)=>({...common,HIVE_BASE_URL:origin,HIVE_HEALTH_URL:origin+"/livez",OPS_ALERT_WEBHOOK_URL:origin+"/v1/ops/events",KOYEB_SERVICE_ID_HIVE:service});
const original=native(PRIVATE_HIVE_ORIGIN,oldId);
const replacement={...native(PRIVATE_HIVE_REPLACEMENT_ORIGIN,newId),HIVE_PRIVATE_ROUTE:"replacement",HIVE_PRIVATE_REPLACEMENT_SERVICE_ID:newId};

test("default original route remains unchanged; replacement requires explicit identity and guarded custody",()=>{
 assert.equal(hiveBaseUrl(original),PRIVATE_HIVE_ORIGIN);
 assert.equal(sageRuntimeConfigured(original),true);
 assert.equal(hiveBaseUrl(replacement),PRIVATE_HIVE_REPLACEMENT_ORIGIN);
 assert.equal(hiveHealthUrl(replacement),PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/livez");
 assert.equal(hiveOpsAlertUrl(replacement),PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/v1/ops/events");
 assert.equal(sageRuntimeConfigured(replacement),true);
 for(const changes of [{HIVE_PRIVATE_ROUTE:""},{HIVE_PRIVATE_ROUTE:"other"},{HIVE_PRIVATE_REPLACEMENT_SERVICE_ID:""},
  {KOYEB_SERVICE_ID_HIVE:oldId},{HIVE_PRIVATE_MESH:"false"},{HIVE_GUARDED_WAKE_ENABLED:"false"},{HIVE_POWER_CUSTODY_ENABLED:"false"},
  {HIVE_BASE_URL:PRIVATE_HIVE_ORIGIN},{HIVE_BASE_URL:"http://hive-private.other.internal:8000"},{HIVE_HEALTH_URL:PRIVATE_HIVE_ORIGIN+"/livez"},
  {OPS_ALERT_WEBHOOK_URL:PRIVATE_HIVE_ORIGIN+"/v1/ops/events"},{MAST_SAGE_RUNTIME_ENABLED:"false"},{MAST_SAGE_STATE_ENABLED:"false"}])
  assert.equal(sageRuntimeConfigured({...replacement,...changes}),false,JSON.stringify(changes));
});

test("actual MAST boot, readiness and ops helpers select only the configured new private service",async()=>{
 let calls=[];
 const stub=async(url,options)=>{calls.push({url,options});return Response.json({ok:true});};
 for(const [path,method] of [["/v1/runtime/boot-custody","GET"],["/readyz","GET"],["/v1/ops/events","POST"]]){
  const url=hiveUrl(path,replacement),headers={authorization:"Bearer fixture-boot"};
  assert.equal(url,PRIVATE_HIVE_REPLACEMENT_ORIGIN+path);
  assert.equal(isSageExternal(url,replacement),false);assert.equal(isSingleDispatch(url,replacement),true);
  const response=await fetchThroughSage(url,{method,headers,...(method==="POST"?{body:"{}"}:{})},replacement,stub);
  assert.equal(response.status,200);assert.deepEqual(calls.at(-1),{url,options:{method,headers,...(method==="POST"?{body:"{}"}:{}),redirect:"error"}});
 }
 await hivePowerControlRequest("release",null,replacement,stub);
 assert.equal(calls.at(-1).url,common.MAST_SAGE_EDGE_URL+"/v1/egress/mast/runtime/hive-power/release");
 assert.equal(calls.at(-1).options.headers.get("x-sage-upstream-authorization"),"Bearer fixture-provider");
 for(const [url,options,config] of [[PRIVATE_HIVE_ORIGIN+"/readyz",{},replacement],
  [PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/readyz",{},original],[PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/readyz",{}, {...original,HIVE_PRIVATE_MESH:"false",MAST_SAGE_RUNTIME_ENABLED:"false"}],
  [PRIVATE_HIVE_ORIGIN+"/readyz",{}, {...replacement,MAST_SAGE_RUNTIME_ENABLED:"false"}],
  ["https://liable-loreen-jonathanharris-57884580.koyeb.app/readyz",{},replacement],
  [PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/v1/chat",{method:"POST",body:"{}"},replacement],
  [PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/readyz?x=1",{},replacement],
  [PRIVATE_HIVE_REPLACEMENT_ORIGIN+"/readyz",{}, {...replacement,MAST_SAGE_RUNTIME_ENABLED:"false"}],
  ["http://hive-private.other.internal:8000/readyz",{},replacement]])
  await assert.rejects(fetchThroughSage(url,options,config,async()=>{throw Error("unexpected fetch");}),/denied|not-selected|required|unverified/);
 assert.equal(calls.length,4);
});
