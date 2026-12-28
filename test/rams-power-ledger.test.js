import test from 'node:test';
import assert from 'node:assert/strict';
import { createPowerLedger, freshWakeRequest, soleHealthyInstance } from '../src/rams-power-ledger.js';
const service='11111111-1111-1111-1111-111111111111';
const old='22222222-2222-2222-2222-222222222222';
const next='33333333-3333-3333-3333-333333333333';
const row=(id,status)=>({id,status,service_id:service});
const reply=(...instances)=>({instances,count:instances.length,offset:0});
test('rolling deployment cannot own guarded lifecycle until old instance is stopped',()=>{
  assert.equal(soleHealthyInstance(reply(row(old,'HEALTHY'),row(next,'STARTING')),service,old),false);
  assert.equal(soleHealthyInstance(reply(row(old,'STOPPING'),row(next,'HEALTHY')),service,next),false);
  assert.equal(soleHealthyInstance(reply(row(old,'STOPPED'),row(next,'HEALTHY')),service,next),true);
  assert.equal(soleHealthyInstance(reply(row(next,'HEALTHY')),service,old),false);
  assert.equal(soleHealthyInstance({...reply(row(next,'HEALTHY')),count:2},service,next),false);
});
test('two scheduler snapshots cannot erase or override authoritative conditional intent',async()=>{
  let record=null, n=0;
  const io={legacyIntent:()=>null,read:async()=>record?structuredClone(record):null,write:async(value,cond)=>{
    if (record?cond.IfMatch!==record.etag:cond.IfNoneMatch!=='*') throw new Error('412');
    record={value,etag:String(++n)};return {ETag:record.etag};
  }};
  const a=createPowerLedger(io),b=createPowerLedger(io);
  assert.equal(await a.readIntent(),null);assert.equal(await b.readIntent(),null);
  const intent={phase:'fencing',token:'a'.repeat(32),bootId:'b'.repeat(32)};
  await a.persist(intent);
  await assert.rejects(b.persist(null),/412/);
  assert.deepEqual(await b.readIntent(),intent);
  await b.persist({...intent,phase:'pause_sent'});
  await assert.rejects(a.persist(null),/412/);
  assert.equal((await a.readIntent()).phase,'pause_sent');
});
test('missing ledger with legacy intent stays fail closed',async()=>{
  const ledger=createPowerLedger({read:async()=>null,legacyIntent:()=>({phase:'pause_sent'}),write:async()=>{throw new Error('must not write')}});
  await assert.rejects(ledger.readIntent(),/not-migrated/);
});
test('only a recent canonical wake reservation is accepted',()=>{
  const now=Date.now();const item={version:1,service:'rams',requestId:'d'.repeat(32),requestedAt:new Date(now).toISOString()};
  assert.equal(freshWakeRequest(item,now),true);
  assert.equal(freshWakeRequest({...item,service:'aims'},now),false);
  assert.equal(freshWakeRequest(item,now+180001),false);
  assert.equal(freshWakeRequest(item,now-5001),false);
});
