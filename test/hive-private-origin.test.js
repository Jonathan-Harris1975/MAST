import assert from "node:assert/strict";
import test from "node:test";
import {hiveBaseUrl,hiveUrl,hiveHealthUrl,hiveOpsAlertUrl,PRIVATE_HIVE_ORIGIN} from "../src/service-origins.js";
test("native HIVE origin applies to every HIVE governance job and rejects an old health or alert override", async()=>{
 const base=PRIVATE_HIVE_ORIGIN;
 const env={HIVE_PRIVATE_MESH:"true",HIVE_BASE_URL:base,HIVE_HEALTH_URL:base+"/livez",OPS_ALERT_WEBHOOK_URL:base+"/v1/ops/events"};
 assert.equal(hiveBaseUrl(env),base);assert.equal(hiveHealthUrl(env),base+"/livez");
 assert.equal(hiveOpsAlertUrl(env),base+"/v1/ops/events");
 for(const v of ["https://public.example","http://hive.other.internal:8000","http://hive.liable-loreen.internal:8001",base+"/path",base+"?wrong=1"])
  assert.throws(()=>hiveBaseUrl({...env,HIVE_BASE_URL:v}),/exact provisioned/);
 assert.throws(()=>hiveUrl("//evil.example",env),/root-relative/);
 assert.throws(()=>hiveHealthUrl({...env,HIVE_HEALTH_URL:"https://public.example/livez"}),/conflicts/);
 assert.throws(()=>hiveOpsAlertUrl({...env,OPS_ALERT_WEBHOOK_URL:"https://public.example/v1/ops/events"}),/conflicts/);
 const prev=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
 try{
  Object.assign(process.env,env);
  const {jobs}=await import("../src/jobs.js?hive-native-route");
  const hive=jobs.filter(x=>x.serviceOrigin==="hive");
  assert.ok(hive.length>=12);
  for(const job of hive){assert.equal(new URL(job.url).origin,base,job.id);assert.equal(new URL(job.targetUrl).origin,base,job.id);}
  const {serviceHealthUrl}=await import("../src/scheduler.js?hive-native-route");
  assert.equal(serviceHealthUrl("hive"),base+"/livez");
 }finally{for(const [k,v] of Object.entries(prev)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});
