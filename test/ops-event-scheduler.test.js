import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(),'mast-ops-entry-'));
process.env.MAST_STATE_BACKEND='local';
process.env.STATE_FILE=join(dir,'state.json');
process.env.OPS_EVENT_MAST_SAGE_ENABLED='true';
process.env.OPS_EVENT_MAST_TOKEN='a'.repeat(43);
const { sendOperationalEvent, getStatus } = await import('../src/scheduler.js');

test('actual scheduler operational sender uses existing durable state, no old HIVE call, exposes only counts',async()=>{
 const original=globalThis.fetch;
 const event={event_id:'mast:job-registry:fixture:invalid',event_type:'scheduler_configuration_invalid',severity:'critical',details:{errors:['synthetic sensitive diagnostic']}};
 let calls=0;
 try {
  globalThis.fetch=async(url,req)=>{
   calls++;assert.equal(url,'https://sage.jonathan-harris.online/v1/ops/events');
   const retained=JSON.parse(await readFile(process.env.STATE_FILE,'utf8')).opsEventCustody[0];
   assert.equal(retained.attempts,1);assert.deepEqual(JSON.parse(req.body),retained.payload);
   assert.equal(req.body.includes('synthetic sensitive diagnostic'),false);
   return Response.json({ok:true,accepted:true,persisted:true,event:{event_id:event.event_id}},{status:202});
  };
  assert.equal((await sendOperationalEvent(event)).ok,true);
  assert.equal((await sendOperationalEvent(event)).deduplicated,true);assert.equal(calls,1);
  const status=await getStatus();assert.deepEqual(status.state.opsEventCustody,{enabled:true,pending:0,held:0,delivered:1});
  assert.equal(JSON.stringify(status.state.opsEventCustody).includes(event.event_id),false);
 } finally {globalThis.fetch=original;await rm(dir,{recursive:true,force:true});}
});
