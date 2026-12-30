import test from 'node:test';
import assert from 'node:assert/strict';
import {ramsBaseUrl, ramsUrl, DEFAULT_RAMS_BASE_URL} from '../src/service-origins.js';
import {ramsBaseUrl as standaloneBase, ensureRamsReady} from '../scripts/monthlyAuditAcceptance.js';

const privateOrigin = 'http://rams.fixture-app.internal:8000';
const privateEnv = {RAMS_PRIVATE_MESH:'true', RAMS_BASE_URL:privateOrigin};
const cases = [
  [{APP_ENV:'production'},null],
  [{NODE_ENV:'production',RAMS_BASE_URL:DEFAULT_RAMS_BASE_URL},null],
  [{APP_ENV:'production',RAMS_PRIVATE_MESH:'false'},null],
  [{APP_ENV:'production',RAMS_PRIVATE_MESH:'false',RAMS_BASE_URL:'https://untrusted.example'},null],
  [{APP_ENV:'production',RAMS_PRIVATE_MESH:'false',RAMS_BASE_URL:DEFAULT_RAMS_BASE_URL},DEFAULT_RAMS_BASE_URL],
  [{APP_ENV:'production',...privateEnv},null],
  [{APP_ENV:'prod',RAMS_PRIVATE_MESH:'true',RAMS_BASE_URL:'http://rams.static-helaina.internal:8000'},'http://rams.static-helaina.internal:8000'],
  [{}, DEFAULT_RAMS_BASE_URL],
  [{RAMS_BASE_URL:'https://sage.example///'}, 'https://sage.example'],
  [privateEnv,privateOrigin],
  [{RAMS_PRIVATE_MESH:'true'},null],
  [{RAMS_BASE_URL:privateOrigin},null],
  ...['http://rams.fixture-app.internal:8001','http://other.fixture-app.internal:8000',
      'http://rams.fixture-app.internal.evil.test:8000','https://sage.example',
      'http://user:pass@rams.fixture-app.internal:8000',
      privateOrigin+'/path', privateOrigin+'?x=1',privateOrigin+'#x',
      'http://127.0.0.1:8000','http://rams..internal:8000'].map(value=>[
      {...privateEnv,RAMS_BASE_URL:value},null]),
  [{RAMS_BASE_URL:'https://user:secret@sage.example'},null],
  [{RAMS_BASE_URL:'https://sage.example/other'},null],
];
test('scheduler and transported acceptance agree on scoped RAMS origin admission',()=>{
  for (const [env, expected] of cases) {
    if(expected) {
      assert.equal(ramsBaseUrl(env),expected);
      assert.equal(standaloneBase(env),expected);
      assert.equal(ramsUrl('/readyz',env),expected+'/readyz');
    } else {
      assert.throws(()=>ramsBaseUrl(env),/RAMS/);
      assert.throws(()=>standaloneBase(env),/RAMS/);
    }
  }
  assert.throws(()=>ramsUrl('//attacker.example',privateEnv));
});
test('all four manual RAMS jobs use the canonical origin without changing schedule',async()=>{
  const prior = {RAMS_BASE_URL:process.env.RAMS_BASE_URL,RAMS_PRIVATE_MESH:process.env.RAMS_PRIVATE_MESH};
  try{
    Object.assign(process.env,privateEnv);
    const {jobs} = await import('../src/jobs.js?rams-origin-contract');
    const actual=jobs.filter(job=>job.serviceOrigin==='rams');
    assert.deepEqual(actual.map(job=>[job.id,job.method,job.targetPath]),[
      ['rams-health','GET','/health'],['rams-readiness','GET','/readiness'],
      ['rams-rebuild-on-brand','POST','/rebuild/on-brand/run'],
      ['rams-report-on-brand-latest','GET','/reports/on-brand/latest'],
    ]);
    for(const job of actual){
      assert.equal(job.schedule.type,'manual');
      assert.equal(job.url,privateOrigin+job.targetPath);
      assert.equal(job.targetUrl,job.url);
      assert.equal(job.authEnv,job.id==='rams-health'?null:'RMS_API_KEY');
    }
  }finally{for(const [key,value] of Object.entries(prior)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});
test('acceptance uses selected private RAMS without redirect or public fallback',async()=>{
  let calls=0;
  await ensureRamsReady({env:{...privateEnv,RMS_API_KEY:'synthetic-test'},fetchImpl:async(url,options)=>{
    calls++;
    assert.equal(url,privateOrigin+'/readyz');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,'Bearer synthetic-test');
    return Response.json({status:'ready'});
  }});
  assert.equal(calls,1);
});
test('invalid private selection fails before contacting anything',async()=>{
  let calls=0;
  await assert.rejects(ensureRamsReady({env:{...privateEnv,RAMS_BASE_URL:'http://bad.example',RMS_API_KEY:'fixture'},fetchImpl:async()=>{calls++;}}),/RAMS_PRIVATE_MESH/);
  assert.equal(calls,0);
});
test('lifecycle uses selected base and rejects a stale public health override',async()=>{
  const prior = Object.fromEntries(['RAMS_BASE_URL','RAMS_PRIVATE_MESH','RAMS_HEALTH_URL'].map(k=>[k,process.env[k]]));
  try {
    const {serviceHealthUrl,ramsPauseReadiness}=await import('../src/scheduler.js');
    Object.assign(process.env,privateEnv);
    delete process.env.RAMS_HEALTH_URL;
    assert.equal(serviceHealthUrl('rams'),privateOrigin+'/livez');
    await ramsPauseReadiness(async(url,options)=>{
      assert.equal(url,privateOrigin+'/livez');
      assert.equal(options.redirect,'error');
      return Response.json({status:'ok',lifecycle:{state:'online',active_pipelines:0}});
    });
    process.env.RAMS_HEALTH_URL=DEFAULT_RAMS_BASE_URL+'/livez';
    assert.throws(()=>serviceHealthUrl('rams'),/conflicts/);
  } finally {for(const [k,v] of Object.entries(prior)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});
