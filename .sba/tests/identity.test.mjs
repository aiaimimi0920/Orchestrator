import assert from 'node:assert/strict';
import test from 'node:test';
import {configuration,cookie,readCookie,redeem,ISSUER} from '../../apps/orch-cf-worker/account/identity.mjs';
import {readBoundedBytes,confirmedJson} from '../../apps/orch-cf-worker/account/bounded-body.mjs';
import {BrowserGrant} from '../../apps/orch-cf-worker/account/session.mjs';

test('production has a pinned issuer, exact origin, unique secure host cookies, and no mock fallback',()=>{
  const base={ORCH_APP_ORIGIN:'https://orch.yamiyu.com',NACCOUNT_CLIENT_ID:'orch-client',ORCH_MASTER_SECRET:'local-test-secret'};
  const cfg=configuration(base);
  assert.equal(cfg.issuer,ISSUER);assert.equal(cfg.redirect,'https://orch.yamiyu.com/auth/callback');
  for(const vars of [{NACCOUNT_CLIENT_ID:''},{ORCH_APP_ORIGIN:'http://orch.yamiyu.com'},
    {NACCOUNT_TEST_ISSUER:'http://127.0.0.1:4888'},{ORCH_APP_ORIGIN:'https://orch.yamiyu.com/untrusted'}])
    assert.equal(configuration({...base,...vars}),null);
  const line=cookie(cfg,'session','a'.repeat(43),60);
  assert.match(line,/^__Host-orch_session=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=60; Secure$/);
  const pair=line.split(';')[0];
  const req=s=>new Request(cfg.origin,{headers:{Cookie:s}});
  assert.equal(readCookie(req(pair),cfg,'session'),'a'.repeat(43));
  assert.equal(readCookie(req(`${pair}; ${pair}`),cfg,'session'),null);
});

test('expired grants and absent cookies do not create business or transaction state',async()=>{
  let stored,alarm;
  const storage={get:()=>stored,delete:()=>{stored=undefined;},put:(_k,v)=>{stored=v;},
    setAlarm:v=>{alarm=v;},transaction:fn=>fn(storage),deleteAll:()=>{stored=undefined;}};
  const grant=new BrowserGrant({storage});
  const call=async(path,body)=>(await grant.fetch(new Request(`https://internal/${path}`,
    {method:'POST',body:body?JSON.stringify(body):undefined}))).json();
  assert.equal(await call('read'),null);assert.equal(stored,undefined);
  const expires=Date.now()-1000;
  await call('create',{expires,data:{test:true}});assert.equal(alarm,expires);
  assert.equal(await call('read'),null);assert.equal(await call('take'),null);assert.equal(stored,undefined);
  await call('create',{expires:Date.now()+1000,data:'valid'});
  assert.equal(await call('take'),'valid');assert.equal(await call('take'),null);
});

test('PKCE exchange rejects ambiguous, oversized or expired identity evidence',async t=>{
  const cfg={client:'local',issuer:'https://issuer.invalid',redirect:'https://app.invalid/auth/callback'};
  const token={access_token:'synthetic',token_type:'Bearer',expires_in:10};
  let now=100000,count,delay,reply,profile;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'manual');
    count++;
    if(url.endsWith('/token')) return reply();
    assert.equal(options.headers.Authorization,'Bearer synthetic');
    now+=delay;
    return profile();
  });
  const exchange=()=>{count=0;return redeem(cfg,'fixture-code','fixture-verifier');};
  const padded=value=>new Response(JSON.stringify(value)+' '.repeat(32768),{headers:{'Content-Type':'application/json'}});
  for(reply of [()=>padded(token),()=>Response.json(token,{status:206}),()=>new Response(JSON.stringify(token)),
    ()=>Response.json({...token,access_token:'two tokens'}),()=>Response.json({...token,access_token:'x'.repeat(8193)})]) {
    await assert.rejects(exchange());assert.equal(count,1);
  }
  reply=()=>Response.json(token);
  delay=0;profile=()=>padded({sub:'A'});
  await assert.rejects(exchange(),/userinfo_rejected/);assert.equal(count,2);
  profile=()=>Response.json({sub:'A'});delay=10000;
  await assert.rejects(exchange(),/expired token/);
  delay=2000;
  const before=now,account=await exchange();
  assert.equal(account.expires,before+10000);
  assert.equal(account.expires-now,8000);
});

test('bounded body reader enforces decoded size and aborts even if cancellation stalls',{timeout:2000},async()=>{
  const headers={'Content-Type':'application/json'};
  const read=(bytes,limit)=>confirmedJson(new Response(bytes,{headers}),new AbortController().signal,limit);
  assert.deepEqual(await read('{"a":1}',7),{a:1});
  assert.equal(await read('{"a":1}',6),null);
  assert.equal(await read(new Uint8Array([123,34,255,34,58,49,125]),7),null);
  for(const overflow of [false,true]) {
    let cancelled=false;
    const stream=new ReadableStream({
      start(c){if(overflow) c.enqueue(new Uint8Array(8));},
      cancel(){cancelled=true;return new Promise(()=>{});}
    });
    const controller=new AbortController();
    const response=new Response(stream,{headers});
    const pending=readBoundedBytes(response,controller.signal,7);
    if(overflow) assert.equal((await pending).status,413);
    else {controller.abort();await assert.rejects(pending,{name:'AbortError'});}
    assert.equal(cancelled,true);assert.equal(response.body.locked,false);
  }
});
