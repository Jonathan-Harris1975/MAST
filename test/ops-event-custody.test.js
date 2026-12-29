import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpsEventCustody, postSageOperationalEvent, projectOperationalEvent, sageOpsEventsEnabled } from '../src/ops-event-custody.js';
const event = {event_id:'mast:job:2026-12-29:failed',event_type:'scheduled_job_failure',severity:'error',summary:'Bearer do-not-copy-secret',details:{job:'job',group:'audit',runKey:'2026-12-29',status:503,operationFailure:{token:'do-not-copy-secret'}}};
const token = 'a'.repeat(43);
test('disabled by default; exact safe projection, no nested provider data or arbitrary service', () => {
 assert.equal(sageOpsEventsEnabled({}),false); assert.equal(sageOpsEventsEnabled({OPS_EVENT_MAST_SAGE_ENABLED:'true'}),true);
 const p=projectOperationalEvent(event,{now:0}); assert.equal(p.source,'mast_runtime'); assert.equal(p.service,'MAST'); assert.equal(p.severity,'warning'); assert.equal(p.occurred_at,'1970-01-01T00:00:00.000Z');
 assert.equal(JSON.stringify(p).includes('do-not-copy'),false); assert.equal(projectOperationalEvent({...event,service:'HIVE'}),null);
 assert.equal(projectOperationalEvent({...event,service:'AIMS'}),null);
 assert.equal(projectOperationalEvent({...event,event_type:'anything'}),null);
 const publishing={event_id:'mast:publishing:2026-12-29:friday-pm:podcast:foo',event_type:'publishing_slot_failure',service:'AIMS',release_id:'a'.repeat(40),details:{operation_id:'2026-12-29:friday-pm',session_id:'TT-2026-12-29',task:'podcast',reason:'PODCAST_TRANSCRIPT_QA_EXHAUSTED'}};
 assert.equal(projectOperationalEvent(publishing).details.reason,publishing.details.reason);
 assert.equal(projectOperationalEvent({...publishing,service:'MAST'}),null);
});
test('exact route, no redirect, dedicated token, strict persistence receipt and identity', async () => {
 const p=projectOperationalEvent(event); let calls=0;
 const response=(status,body)=>new Response(JSON.stringify(body),{status});
 const env={OPS_EVENT_MAST_TOKEN:token};
 assert.equal((await postSageOperationalEvent(p,{env:{},fetcher:()=>{throw Error('must not call')}})).reason,'not-configured');
 const send=body=>postSageOperationalEvent(p,{env,fetcher:async(url,opts)=>{
 calls++; assert.equal(url,'https://sage.jonathan-harris.online/v1/ops/events'); assert.equal(opts.redirect,'error'); assert.equal(opts.headers.authorization,`Bearer ${token}`); assert.deepEqual(JSON.parse(opts.body),p); return body; }});
 assert.equal((await send(response(202,{ok:true,accepted:true,persisted:true,event:{event_id:p.event_id}}))).ok,true);
 assert.equal((await send(response(202,{ok:true,accepted:true,persisted:true,event:{event_id:'wrong'}}))).ok,false);
 assert.equal((await send(response(200,{ok:true,accepted:true,persisted:true,event:{event_id:p.event_id}}))).ok,false);
 assert.equal((await send(response(202,{ok:true,accepted:true,event:{event_id:p.event_id}}))).retry,true);
 assert.equal((await send(response(403,{}))).retry,false); assert.equal(calls,5);
});
function fixture(){let rows=[], durable=[], time=1, failSave=false, calls=[];
 let postResult={ok:false,retry:true,status:503};
 const factory=()=>createOpsEventCustody({getRows:()=>rows,setRows:r=>rows=r,save:async()=>{if(failSave)throw Error('state'); durable=structuredClone(rows)},now:()=>time,post:async p=>{assert.equal(durable.find(r=>r.payload.event_id===p.event_id).attempts,rows.find(r=>r.payload.event_id===p.event_id).attempts);calls.push(structuredClone(p));return postResult;}});
 return {factory,rows:()=>rows,calls,advance:n=>time+=n,fail:v=>failSave=v,result:r=>postResult=r,restart:()=>rows=structuredClone(durable)};
}
test('reservation persisted before POST, restart retry keeps exact payload and bounds attempts, delivered duplicate never reposts',async()=>{
 const f=fixture();let c=f.factory();assert.equal((await c.send(event)).ok,false); assert.equal(f.calls.length,1); f.restart();c=f.factory();
 assert.equal((await c.send({...event,summary:'different'})).reason,'retry-pending'); f.advance(60_000);assert.equal((await c.retryOne()).ok,false);f.advance(120_000);f.result({ok:true,status:202});assert.equal((await c.retryOne()).ok,true);
 assert.deepEqual(f.calls[0],f.calls[1]);assert.deepEqual(f.calls[1],f.calls[2]);assert.equal((await c.send(event)).deduplicated,true);assert.equal(f.calls.length,3);
});
test('no POST on failed persistence, terminal or exhausted work retained, concurrent same identity dedupes',async()=>{
 const f=fixture(),c=f.factory();f.fail(true);assert.equal((await c.send(event)).reason,'reservation-unverified');assert.equal(f.calls.length,0);f.fail(false);f.advance(60_000);
 f.result({ok:false,retry:false,status:403});await c.retryOne();assert.equal(f.rows()[0].outcome,'held');f.advance(1_000_000);await c.retryOne();assert.equal(f.calls.length,1);
 const second={...event,event_id:'mast:next'};f.result({ok:true,status:202});const results=await Promise.all([c.send(second),c.send(second)]);assert.equal(results.every(r=>r.ok),true);assert.equal(f.calls.length,2);
 const third={...event,event_id:'mast:three'};f.result({ok:false,retry:true,status:503});await c.send(third);f.advance(60_000);await c.retryOne();f.advance(120_000);await c.retryOne();assert.equal(f.rows().find(r=>r.payload.event_id==='mast:three').outcome,'held');f.advance(1_000_000);await c.retryOne();assert.equal(f.calls.length,5);
});

test('expired pending records are held without replay after restart',async()=>{
 const f=fixture();let c=f.factory();await c.send(event);f.advance(16*60_000);f.restart();c=f.factory();await c.retryOne();assert.equal(f.calls.length,1);assert.equal(f.rows()[0].outcome,'held');
});
