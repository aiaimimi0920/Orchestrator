'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash,randomBytes}=require('node:crypto');
const {login,refresh}=require('./login.cjs');
const {transport}=require('./scheduler.cjs');
const random=()=>randomBytes(32).toString('base64url');

test('renewal is explicit, TTL-bound, short access tokens rotate, and refresh failure cannot widen scope',async()=>{
  const original=global.fetch,origin='https://hub.invalid',workspace='a'.repeat(64),refreshExpires=Date.now()+86400000;
  let exchange,refreshCount=0;
  global.fetch=async(url,options)=>{
    const path=new URL(url).pathname;
    if(path==='/auth/compute/exchange') {
      exchange=JSON.parse(options.body);assert.equal(exchange.remember_secs,604800);
      const challenge=exchange.until+'.'+createHash('sha256').update('orch-cli:604800:'+origin+':'+exchange.until+':'+exchange.proof).digest('base64url');
      return Response.json({scope:'compute',workspace,expires:Math.min(Date.now()+3600000,refreshExpires),token:'orch_compute_'+challenge+'.'+random(),refresh_expires:refreshExpires,refresh_token:'orch_refresh_'+challenge+'.'+random()});
    }
    assert.equal(path,'/auth/compute/refresh');assert.equal(options.headers.Authorization.startsWith('Bearer orch_refresh_'),true);
    refreshCount++;const old=options.headers.Authorization.slice(7);
    return Response.json({scope:'compute',workspace,expires:Math.min(Date.now()+3600000,refreshExpires),refresh_expires:refreshExpires,refresh_token:old,refresh_count:refreshCount,last_refresh_ms:Date.now(),token:'orch_compute_'+old.slice('orch_refresh_'.length,old.lastIndexOf('.'))+'.'+random()});
  };
  try {
    let shown;const auth=await login(origin,v=>shown=v,undefined,undefined,'7d');
    assert.match(shown.code,/^renew\.604800\.\d{13}\.[\w-]{43}$/);assert.equal(auth.workspace,workspace);assert.ok(auth.refreshExpires>auth.expires);
    const updated=await refresh(auth);assert.equal(updated.refreshToken,auth.refreshToken);assert.ok(updated.expires>=auth.expires);
    const now=Date.now;try {
      Date.now=()=>refreshExpires-1000;
      const final=await refresh(updated);assert.equal(final.expires,refreshExpires);
      Date.now=()=>refreshExpires;await assert.rejects(refresh(final),/计算授权过期/);
    } finally {Date.now=now;}
    await assert.rejects(login(origin,()=>{},undefined,undefined,'90d'),/续授权期限无效/);
    const expired={...auth,refreshExpires:Date.now()-1},before=refreshCount;await assert.rejects(refresh(expired),/计算续授权凭据无效/);assert.equal(refreshCount,before);
    assert.ok(exchange.until>Date.now()-300000);
  } finally {global.fetch=original;}
});

test('resident transport rotates once across in-flight reads and never retries an uncertain write',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const origin='https://hub.invalid',workspace='a'.repeat(64),challenge=Date.now()+'.'+random();
  const access=()=>'orch_compute_'+challenge+'.'+random();
  let stored={origin,workspace,scope:'compute',token:access(),expires:Date.now()+3600000,
    refreshToken:'orch_refresh_'+challenge+'.'+random(),refreshExpires:Date.now()+86400000};
  let count=0,writes=0,saves=0;
  const store={read:async()=>stored,write:async a=>{saves++;stored=a;}};
  const original=global.fetch;t.after(()=>{global.fetch=original;});
  global.fetch=async(url,opts)=>{
    const path=new URL(url).pathname;
    if(path==='/auth/compute/refresh') {
      assert.equal(opts.headers.Authorization,'Bearer '+stored.refreshToken);
      return Response.json({workspace,scope:'compute',token:access(),expires:Date.now()+3600000,
        refresh_count:++count,last_refresh_ms:Date.now(),refresh_token:stored.refreshToken,refresh_expires:stored.refreshExpires});
    }
    if(path==='/auth/compute/session') return Response.json({workspace,scope:'compute',expires:Date.now()+3600000,direct:false});
    assert.equal(opts.headers.Authorization,'Bearer '+stored.token);
    if(opts.method==='POST') {writes++;return Response.json({},{status:401});}
    return Response.json([]);
  };
  const client=await transport(undefined,store);assert.equal(count,0);
  t.mock.timers.tick(3590000);
  await Promise.all([client.request('/v1/nodes'),client.request('/v1/builds')]);
  assert.equal(count,1);assert.equal(saves,1);
  await assert.rejects(client.request('/v1/task-submissions',{}),/HTTP 401/);
  assert.equal(writes,1);assert.equal(count,1);
  stored=null;t.mock.timers.tick(3600000);
  await assert.rejects(client.request('/v1/nodes'),/身份已变更/);assert.equal(count,1);
});
