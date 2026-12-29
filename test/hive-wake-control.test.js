import test from "node:test";
import assert from "node:assert/strict";
import {advanceHiveWake,validHiveWakeRequest,verifiedHiveProvider} from "../src/hive-wake-control.js";
const now=Date.parse("2026-12-28T21:30:00.000Z");
const id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",dep="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",instance="cccccccc-cccc-cccc-cccc-cccccccccccc";
const request=(over={})=>({version:1,service:"hive",requestId:"a".repeat(32),requestedAt:new Date(now).toISOString(),expiresAt:new Date(now+120000).toISOString(),...over});
const service=(status,over={})=>({id,status,active_deployment_id:dep,latest_deployment_id:dep,paused_at:new Date(now-5000).toISOString(),...over});
const row=(status,over={})=>({id:instance,service_id:id,deployment_id:dep,status,...over});
const instances=(items=[])=>({offset:0,count:items.length,instances:items});
const state=(status,rows=[],over={})=>({service:service(status,over),instances:instances(rows)});
function fake(readbacks,{resumeResult=true,initial=null,failCAS=false}={}){
 let intent=initial,posts=0,writes=0,providerReads=0,owners=0;
 const io={serviceId:id,now:()=>now,
  async assertOwner(){owners++;},
  async readIntent(){return intent;},
  async writeIntent(value,condition){
   writes++;
   assert.deepEqual(condition,intent?{IfMatch:intent.etag}:{IfNoneMatch:"*"});
   if(failCAS)throw Error("precondition-failed");
   intent={etag:'"'+writes+'"',value};
  },
  async provider(){return readbacks[Math.min(providerReads++,readbacks.length-1)];},
  async resume(){posts++;if(resumeResult instanceof Error)throw resumeResult;return resumeResult;},
 };
 return {io,get stats(){return{intent,posts,writes,providerReads,owners};}};
}
test("request must match exact unexpired 120s HIVE contract",()=>{
 assert.equal(validHiveWakeRequest(request(),now),true);
 for(const over of [{service:"rams"},{requestId:"x"},{expiresAt:new Date(now).toISOString()},
  {expiresAt:new Date(now+120001).toISOString()},{requestedAt:new Date(now+5001).toISOString()},
  {host:"other"},{requestedAt:"garbage"}])assert.equal(validHiveWakeRequest(request(over),now),false);
});
test("healthy requires exact HIVE provider ID and sole matching healthy active deployment",async()=>{
 const good=fake([state("HEALTHY",[row("HEALTHY")])]);
 assert.deepEqual(await advanceHiveWake(request(),good.io),{state:"healthy"});
 assert.equal(good.stats.posts,0);
 for(const bad of [
   state("HEALTHY",[]),state("HEALTHY",[row("HEALTHY",{deployment_id:id})]),
   state("HEALTHY",[row("HEALTHY"),row("STOPPING")]),
   state("HEALTHY",[row("HEALTHY",{service_id:dep})]),
 ])assert.equal(verifiedHiveProvider(bad.service,bad.instances,id).state,"unknown");
});
test("native sleeping is not healthy and does not blindly resume",async()=>{
 const f=fake([state("HEALTHY",[row("SLEEPING")])]);
 assert.equal((await advanceHiveWake(request(),f.io)).state,"blocked");
 assert.equal(f.stats.posts,0);
 assert.equal(f.stats.writes,0);
});
test("paused service must have no active instance and a verifiable pause epoch",async()=>{
 for(const snapshot of [state("PAUSED",[row("STOPPING")]),state("PAUSED",[],{paused_at:null}),state("PAUSED",[],{active_deployment_id:null,latest_deployment_id:null})]){
  const f=fake([snapshot]);assert.notEqual((await advanceHiveWake(request(),f.io)).state,"healthy");assert.equal(f.stats.posts,0);
 }
});
test("CAS claim precedes exactly one provider resume; explicit readback determines starting",async()=>{
 const f=fake([state("PAUSED"),state("PAUSED"),state("RESUMING",[row("STARTING")])]);
 assert.equal((await advanceHiveWake(request(),f.io)).state,"starting");
 assert.equal(f.stats.posts,1);assert.equal(f.stats.intent.value.phase,"resume_claimed");assert.equal(f.stats.providerReads,3);
 const next=fake([state("PAUSED")],{initial:f.stats.intent});
 assert.equal((await advanceHiveWake(request({requestId:"d".repeat(32)}),next.io)).state,"unknown");
 assert.equal(next.stats.posts,0);
});
test("unknown mutation, response failure and absent readback never replay",async()=>{
 for(const outcome of [false,new Error("timeout"),true]){
  const f=fake([state("PAUSED")],{resumeResult:outcome});
  assert.equal((await advanceHiveWake(request(),f.io)).state,"unknown");assert.equal(f.stats.posts,1);
  const next=fake([state("PAUSED",[],{paused_at:new Date(now-3000).toISOString()})],{initial:f.stats.intent});
  assert.equal((await advanceHiveWake(request({requestId:"d".repeat(32)}),next.io)).state,"unknown");
  assert.equal(next.stats.posts,0);
 }
});
test("only healthy readback may settle unknown claim; a later distinct pause epoch can resume",async()=>{
 const first=fake([state("PAUSED"),state("PAUSED"),state("PAUSED")]);
 await advanceHiveWake(request(),first.io);
 const second=fake([state("HEALTHY",[row("HEALTHY")])],{initial:first.stats.intent});
 assert.equal((await advanceHiveWake(request(),second.io)).state,"healthy");
 assert.equal(second.stats.intent.value.phase,"resume_observed");
 const same=fake([state("PAUSED")],{initial:second.stats.intent});
 assert.equal((await advanceHiveWake(request(),same.io)).state,"unknown");assert.equal(same.stats.posts,0);
 const later=state("PAUSED",[],{paused_at:new Date(now-3000).toISOString()});
 const third=fake([later,later,state("RESUMING")],{initial:second.stats.intent});
 assert.equal((await advanceHiveWake(request({requestId:"d".repeat(32)}),third.io)).state,"starting");
 assert.equal(third.stats.posts,1);
});
test("failed CAS, changed epoch or already starting cannot reach a provider mutation",async()=>{
 const failed=fake([state("PAUSED")],{failCAS:true});
 await assert.rejects(advanceHiveWake(request(),failed.io),/precondition/);assert.equal(failed.stats.posts,0);
 const changed=fake([state("PAUSED"),state("HEALTHY",[row("HEALTHY")])]);
 assert.equal((await advanceHiveWake(request(),changed.io)).state,"unknown");assert.equal(changed.stats.posts,0);
 const starting=fake([state("RESUMING")]);
 assert.equal((await advanceHiveWake(request(),starting.io)).state,"starting");assert.equal(starting.stats.posts,0);
});
test("expired or malformed mailbox never calls provider",async()=>{
 const f=fake([state("PAUSED")]);
 assert.equal((await advanceHiveWake(request({expiresAt:new Date(now-1).toISOString()}),f.io)).state,"blocked");
 assert.equal(f.stats.providerReads,0);assert.equal(f.stats.posts,0);
});

test("actual service-wide xyz deployment proves healthy without resume; regional ID is not a substitute",async()=>{
 const current={id:instance,service_id:id,xyz_deployment_id:dep,regional_deployment_id:id,status:"HEALTHY"};
 const healthy=fake([state("HEALTHY",[current])]);
 assert.deepEqual(await advanceHiveWake(request(),healthy.io),{state:"healthy"});
 assert.equal(healthy.stats.owners,1);assert.equal(healthy.stats.posts,0);assert.equal(healthy.stats.writes,0);
 const both=fake([state("HEALTHY",[{...current,deployment_id:dep}])]);
 assert.deepEqual(await advanceHiveWake(request(),both.io),{state:"healthy"});
 assert.equal(both.stats.posts,0);
 const regionalOnly={id:instance,service_id:id,regional_deployment_id:dep,status:"HEALTHY"};
 for(const wrong of [
  regionalOnly,{...current,xyz_deployment_id:id,deployment_id:dep},{...current,deployment_id:id},
  {...current,xyz_deployment_id:null,deployment_id:dep},{...current,deployment_id:null},
  {...current,xyz_deployment_id:[dep]},{...current,xyz_deployment_id:"invalid"},
  {...current,xyz_deployment_id:id,regional_deployment_id:dep},
 ]){
  const f=fake([state("HEALTHY",[wrong])]);
  assert.deepEqual(await advanceHiveWake(request(),f.io),{state:"unknown"});
  assert.equal(f.stats.posts,0);assert.equal(f.stats.writes,0);
 }
 const invalidActive=fake([state("HEALTHY",[current],{active_deployment_id:null})]);
 assert.deepEqual(await advanceHiveWake(request(),invalidActive.io),{state:"unknown"});
 assert.equal(invalidActive.stats.posts,0);
});
