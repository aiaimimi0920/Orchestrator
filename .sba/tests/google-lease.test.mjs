// Isolated workerd only. Intercept *every* outbound request. No real OAuth
// configuration, persistent account data or network fallback is permitted.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('Worker bounds OAuth replies before committing a lease or spending quota',async t=>{
  const dir=fileURLToPath(new URL('../../apps/orch-cf-worker/build/',import.meta.url));
  const admin=randomUUID();
  const valid={access_token:'fixture-access',token_type:'Bearer',expires_in:3600};
  let reply,posts=0,unexpected=0;
  const outboundService=async req=>{
    if(req.url!=='https://oauth2.googleapis.com/token' || req.method!=='POST' ||
       await req.text()!=='client_id=fixture&client_secret=synthetic&refresh_token=local&grant_type=refresh_token') {
      unexpected++;
      return new Response(null,{status:403});
    }
    posts++;
    return reply();
  };
  const mf=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:0,compatibilityDate:'2025-04-01',modulesRoot:dir,
    modules:[{type:'ESModule',path:join(dir,'index.js')},{type:'CompiledWasm',path:join(dir,'index_bg.wasm')}],
    durableObjects:{HUB_COORDINATOR:{className:'HubCoordinatorDo',useSQLite:true}},
    bindings:{ORCH_MASTER_SECRET:randomUUID(),ORCH_ADMIN_TOKEN:admin},outboundService,
  }));
  const call=(path,body)=>mf.dispatchFetch('http://127.0.0.1/v1/'+path,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined});
  const lease=()=>call('accounts/lease',{provider:'google',scopes:['read'],ttl_secs:60});
  const used=async()=>((await (await call('accounts')).json())[0]).quota_used;
  const size=65536;
  const padded=n=>{
    const body=JSON.stringify(valid);
    return new Response(new ReadableStream({start(controller){
      controller.enqueue(new TextEncoder().encode(body));
      controller.enqueue(new Uint8Array(n-body.length).fill(32));
      controller.close();
    }}),{headers:{'Content-Type':'application/json; charset=utf-8'}});
  };
  try {
    const secret_payload=JSON.stringify({client_id:'fixture',client_secret:'synthetic',refresh_token:'local'});
    const res=await call('accounts',{account_id:'fixture',label:'offline',provider:'google',scopes:['read'],priority:1,
      quota_limit:1,secret_payload});
    assert.equal(res.status,201);
    const {credential_revision}=await res.json();
    const cases=[
      ['rejected',()=>Response.json(valid,{status:400})],
      ['redirect',()=>new Response(null,{status:307,headers:{Location:'https://unexpected.invalid/'}})],
      ['oversize',()=>padded(size+1)],
      ['wrong type',()=>Response.json({...valid,token_type:'other'})],
      ['too long',()=>Response.json({...valid,access_token:'a'.repeat(8193)})],
      ['ambiguous',()=>Response.json({...valid,error:'invalid_grant'})],
      ['non JSON content type',()=>new Response(JSON.stringify(valid))],
      ['invalid bytes',()=>new Response(Uint8Array.from([123,255,125]),{headers:{'Content-Type':'application/json'}})],
    ];
    for(const [index,[name,respond]] of cases.entries()){
      reply=respond;
      const failed=await lease();
      assert.equal(unexpected,0,name+' unexpected outbound call');
      if(posts!==index+1) {
        const reason=await failed.text();
        const known=['Google OAuth refresh unavailable','invalid Google OAuth response','no eligible','no available','cannot prepare OAuth','invalid Google OAuth configuration'].find(r=>reason.includes(r));
        assert.fail(name+' did not reach provider: '+(known||'unclassified error'));
      }
      assert.equal(failed.status,422,name);
      assert.ok(!(await failed.text()).includes(valid.access_token),name);
      assert.equal(await used(),0,name);
    }
    // Replace the envelope while the actual DO awaits the provider. Even
    // identical secret input gets a new revision. Never charge the new one.
    const reached=Promise.withResolvers(),release=Promise.withResolvers();
    reply=async()=>{reached.resolve();await release.promise;return Response.json(valid);};
    const pending=lease();
    try {
      assert.equal(await Promise.race([reached.promise.then(()=>true),pending.then(()=>false)]),true,
        'provider was not reached');
      const rotate=await call('account-changes',{operation:'rotate',account_id:'fixture',provider:'google',
        expected_revision:credential_revision,secret_payload});
      assert.equal(rotate.status,200);
      assert.notEqual((await rotate.json()).credential_revision,credential_revision);
    } finally {release.resolve();}
    const stale=await pending;
    assert.equal(stale.status,422);
    assert.ok((await stale.text()).includes('account replaced during OAuth refresh'));
    assert.equal(await used(),0);
    reply=()=>padded(size);
    const granted=await lease();
    assert.equal(granted.status,200);
    assert.ok((await granted.json()).credential_value===valid.access_token);
    assert.equal(await used(),1);
    assert.equal((await lease()).status,422);
    assert.equal(posts,cases.length+2);
    assert.equal(unexpected,0);
    t.diagnostic(cases.length+' rejected provider replies, in-flight rotation fenced, exact 64 KiB accepted, quota spent once');
  } finally {await mf.dispose();}
});
