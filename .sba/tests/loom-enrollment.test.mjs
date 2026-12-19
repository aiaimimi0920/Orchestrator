import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {enroll,ENROLLMENT_URL,validEnrollmentInput,verifiedEnrollment} from '../../apps/orch-cf-worker/account/enrollment.mjs';
import {LoomRegistry} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

const cfg={issuer:'https://auth.aiaimimi.com',origin:'https://orch.yamiyu.com'};
const key=Buffer.alloc(32,7), body={ticket:Buffer.alloc(32,9).toString('base64url'),signature:Buffer.alloc(64,5).toString('base64')};
const record=(overrides={})=>({protocol:'loom.enrollment.v1',issuer:cfg.issuer,subject:'subject-A',audience:cfg.origin,
  loomId:'loom-'+createHash('sha256').update(key).digest('hex'),publicKey:key.toString('base64'),
  bindingVersion:1,enrollmentGeneration:1,label:'Loom A',verifiedAt:Date.now()-1,expiresAt:Date.now()+120000,...overrides});
const request=value=>new Request(cfg.origin+'/v1/loom/enroll',{method:'POST',
  headers:{'Content-Type':'application/json'},body:typeof value==='string'?value:JSON.stringify(value)});
const credentials={NACCOUNT_ORCH_CLIENT_ID:'orch-service',NACCOUNT_ORCH_CLIENT_SECRET:'fixture-only-secret'};
function namespace(stored=[]) {
  return {idFromName:name=>({toString:()=>createHash('sha256').update(name).digest('hex')}),
    get:id=>({fetch:async req=>{assert.equal(req.url,ENROLLMENT_URL);
      assert.equal(req.headers.get('Authorization'),null);assert.equal(req.headers.get('Cookie'),null);
      stored.push({workspace:id.toString(),body:await req.json()});return Response.json({registered:true});}})};
}

test('exact public shape and canonical key/signature encodings',async()=>{
  assert.equal(validEnrollmentInput(body),true);
  for(const value of [null,[],{}, {...body,owner:'someone'}, {...body,signature:body.signature.replace(/=/g,'')},
    {...body,ticket:'_'.repeat(43)}, {...body,signature:Buffer.alloc(63).toString('base64')}])
    assert.equal(validEnrollmentInput(value),false);
  assert.equal(await verifiedEnrollment(record(),cfg),true);
  for(const change of [{audience:cfg.origin+'/'},{issuer:cfg.issuer+'/'},{subject:''},{subject:' '.repeat(10)},
    {owner:'forged'},{publicKey:key.toString('base64url')},{loomId:'loom-'+'0'.repeat(64)},
    {bindingVersion:0},{enrollmentGeneration:1.5},{verifiedAt:Date.now()+60000},{expiresAt:Date.now()-1},
    {verifiedAt:'2026-11-28T00:00:00Z'},{label:12}])
    assert.equal(await verifiedEnrollment(record(change),cfg),false,JSON.stringify(change));
});

test('isolated owner derivation and exactly two upstream calls without credential persistence',async t=>{
  const stored=[],calls=[];
  let subject='subject-A';
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/token')) {
      assert.equal(options.headers.Authorization,'Basic '+Buffer.from('orch-service:fixture-only-secret').toString('base64'));
      assert.equal(options.body.get('scope'),'loom.enroll.consume');
      return Response.json({access_token:'short-lived-secret',token_type:'Bearer',expires_in:60,scope:'loom.enroll.consume'});
    }
    assert.equal(options.headers.Authorization,'Bearer short-lived-secret');
    assert.deepEqual(JSON.parse(options.body),{...body,audience:cfg.origin});
    return Response.json(record({subject}));
  });
  const env={...credentials,ACCOUNT_HUB:namespace(stored)};
  const a=await (await enroll(request(body),env,cfg)).json();
  subject='subject-B';const b=await (await enroll(request(body),env,cfg)).json();
  subject='subject-A';const a2=await (await enroll(request(body),env,cfg)).json();
  assert.notEqual(a.workspace,b.workspace);assert.equal(a.workspace,a2.workspace);
  assert.deepEqual(Object.keys(a).sort(),['canExecute','loomId','online','state','workspace'].sort());
  assert.equal(a.online,null);assert.equal(a.canExecute,false);assert.equal(calls.length,6);
  for(let i=0;i<calls.length;i+=2) {
    assert.equal(calls[i].options.signal,calls[i+1].options.signal);
    assert.equal(calls[i].options.redirect,'manual');assert.equal(calls[i+1].options.redirect,'manual');
  }
  assert.doesNotMatch(JSON.stringify(stored),/subject-A|subject-B|short-lived-secret|fixture-only-secret|signature|ticket|publicKey/);
});

test('invalid input/config, redirects, replay and untrusted results fail without retries',async t=>{
  const env={...credentials,ACCOUNT_HUB:namespace()}, calls=[];
  let outcome='token-redirect';
  t.mock.method(globalThis,'fetch',async(url)=>{
    calls.push(url);
    if(url.endsWith('/token')) return outcome==='token-redirect'?new Response(null,{status:302,headers:{Location:'https://evil.invalid'}}):
      Response.json({access_token:'secret',token_type:'Bearer',expires_in:60,scope:'loom.enroll.consume'});
    if(outcome==='replay') return Response.json({error:'secret upstream detail'},{status:409});
    if(outcome==='consume-redirect') return new Response(null,{status:307,headers:{Location:'https://evil.invalid'}});
    return Response.json(record(outcome==='expired'?{expiresAt:Date.now()-1}:{audience:'https://evil.invalid'}));
  });
  for(const value of [{...body,owner:'spoof'},'x'.repeat(4097)])
    assert.ok([400,413].includes((await enroll(request(value),env,cfg)).status));
  const streamed=new Request(cfg.origin+'/v1/loom/enroll',{method:'POST',duplex:'half',
    headers:{'Content-Type':'application/json'},body:new ReadableStream({start(controller){
      controller.enqueue(new Uint8Array(2048));controller.enqueue(new Uint8Array(2049));controller.close();
    }})});
  assert.equal((await enroll(streamed,env,cfg)).status,413);
  assert.equal((await enroll(request(body),{ACCOUNT_HUB:env.ACCOUNT_HUB},cfg)).status,503);
  assert.equal(calls.length,0);
  assert.equal((await enroll(request(body),env,cfg)).status,503);assert.equal(calls.length,1);
  for(const name of ['replay','consume-redirect','expired','wrong-audience']) {
    outcome=name;const before=calls.length,res=await enroll(request(body),env,cfg);
    assert.equal(res.status,name==='replay'?409:name==='consume-redirect'?503:502);
    assert.equal(calls.length-before,2);assert.doesNotMatch(await res.text(),/secret upstream detail/);
  }
});

test('consumption followed by storage failure returns no success and never retries',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async()=>++count===1?
    Response.json({access_token:'secret',token_type:'Bearer',expires_in:60,scope:'loom.enroll.consume'}):Response.json(record()));
  const ns=namespace();ns.get=()=>({fetch:async()=>{throw Error('lost storage reply');}});
  const res=await enroll(request(body),{...credentials,ACCOUNT_HUB:ns},cfg);
  assert.equal(res.status,503);assert.match(await res.text(),/新票据/);assert.equal(count,2);
});

test('bounded S2S responses and an exact storage acknowledgement are required after consume',async t=>{
  const token={access_token:'secret',token_type:'Bearer',expires_in:60,scope:'loom.enroll.consume'};
  const ack={registered:true},env={...credentials,ACCOUNT_HUB:namespace()};
  const oversized=value=>new Response(JSON.stringify(value)+' '.repeat(32768),{headers:{'Content-Type':'application/json'}});
  let calls,stores,first,second,receipt;
  t.mock.method(globalThis,'fetch',async()=>++calls===1?first():second());
  env.ACCOUNT_HUB.get=()=>({fetch:async()=>{stores++;return receipt();}});
  const check=async(status,expectedCalls,expectedStores)=>{
    calls=stores=0;
    const res=await enroll(request(body),env,cfg);
    assert.deepEqual([res.status,calls,stores],[status,expectedCalls,expectedStores]);
    assert.doesNotMatch(await res.text(),/secret|subject-A|"registered"|signature/);
  };
  first=()=>oversized(token);await check(502,1,0);
  first=()=>Response.json({...token,access_token:'secret invalid'});await check(502,1,0);
  first=()=>Response.json(token);second=()=>oversized(record());await check(502,2,0);
  second=()=>Response.json(record(),{status:202});await check(502,2,0);
  second=()=>Response.json(record());
  for(receipt of [()=>Response.json({registered:false}),()=>Response.json({...ack,owner:'subject-A'}),
    ()=>new Response(null,{status:204}),()=>Response.json(ack,{status:202}),()=>oversized(ack),
    ()=>new Response(JSON.stringify(ack))]) await check(503,2,1);
  receipt=()=>Response.json({error:'secret'},{status:409});await check(409,2,1);
});

test('SQLite registry is transactional, idempotent, monotonic and independent of nodes',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE nodes (node_id TEXT PRIMARY KEY)');
  const storage={sql:{exec:(sql,...args)=>({toArray:()=>db.prepare(sql).all(...args)})},
    transactionSync:fn=>{db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
  // exec must execute immediately, matching Durable Object SQLite semantics.
  storage.sql.exec=(sql,...args)=>{const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};};
  const registry=new LoomRegistry(storage), raw=record();
  const entry={loomId:raw.loomId,label:'first',bindingVersion:1,enrollmentGeneration:2,lastEnrolledAt:raw.verifiedAt};
  try {
    assert.equal(registry.enroll({...entry,owner:'spoof'}).status,400);
    assert.equal(registry.enroll({...entry,enrollmentGeneration:-1}).status,400);
    assert.equal(registry.enroll(entry).status,200);
    assert.equal(registry.enroll({...entry,label:'duplicate must not overwrite'}).status,200);
    assert.equal(registry.enroll({...entry,enrollmentGeneration:1}).status,409);
    let rows=(await registry.list().json()).looms;assert.equal(rows[0].label,'first');assert.equal(rows.length,1);
    assert.equal(registry.enroll({...entry,label:'new',enrollmentGeneration:3}).status,200);
    rows=(await registry.list().json()).looms;
    assert.equal(rows[0].label,'new');assert.equal(rows[0].state,'registered');assert.equal(rows[0].online,null);
    assert.equal(rows[0].canExecute,false);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n,0);
    assert.doesNotMatch(JSON.stringify(rows),/publicKey|subject|ticket|signature|token/);
    const original=storage.sql.exec;
    storage.sql.exec=(sql,...args)=>{const result=original(sql,...args);if(sql.startsWith('INSERT')) throw Error('simulated write failure');return result;};
    assert.throws(()=>registry.enroll({...entry,label:'must rollback',enrollmentGeneration:4}),/simulated write failure/);
    storage.sql.exec=original;
    assert.equal((await registry.list().json()).looms[0].label,'new');
  } finally {db.close();}
});
