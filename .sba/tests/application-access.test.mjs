import assert from 'node:assert/strict';
import test from 'node:test';
import {applicationRoute} from '../../apps/orch-cf-worker/account/application-access.mjs';
import {BrowserGrant,grant,realm} from '../../apps/orch-cf-worker/account/session.mjs';
import {random} from '../../apps/orch-cf-worker/account/identity.mjs';
import {challenge} from '../../apps/orch-compute/authorize.mjs';

test('explicit permanent application survives logout, >1h and 100 points, scoped admission and immediate revoke',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const cfg={origin:'https://fixture.invalid',client:'orch',issuer:'fixture',redirect:'/auth/callback'};
  const workspace='a'.repeat(64),project=crypto.randomUUID(),guard=random(),sid=random(),expires=now+900000;
  const objects=new Map(),bucket=new Map(),env={BROWSER_GRANT:{idFromName:x=>x,get(id){
    if(!objects.has(id)) {
      const data=new Map(),storage={transaction:fn=>fn(storage),get:k=>structuredClone(data.get(k)),
        put:(k,v)=>data.set(k,structuredClone(v)),delete:k=>data.delete(k),setAlarm(){},deleteAll:()=>data.clear()};
      const obj=new BrowserGrant({storage},env);objects.set(id,{fetch:(url,opts)=>obj.fetch(new Request(url,opts))});
    }
    return objects.get(id);
  }},SNAPSHOT_BUCKET:{put:(k,v)=>bucket.set(k,v),get:(k,o)=>{
    const bytes=bucket.get(k);return bytes && {body:bytes.slice(o?.range.offset??0),size:bytes.length,text:()=>new TextDecoder().decode(bytes)};
  }}};
  const login=()=>grant(env,'session',sid,'create',{expires:now+900000,data:{workspace,guard,realm:realm(cfg),expires:now+900000}});
  await login();
  const headers={Origin:cfg.origin,Cookie:'__Host-orch_session='+sid,'X-Orch-Session':guard};
  const hub=cfg.origin+'/auth/application',policy={node:'pc',workspace:'Judge',nodeBinary:'/usr/bin/node'};
  let count=0,running=true;
  const forward=async(req,owner,path)=>{
    assert.equal(owner,workspace);assert.ok(!req.headers.has('Authorization'));
    if(path==='/v1/nodes') return Response.json([{node_id:'pc',online:true,last_heartbeat_ms:now,workspaces:[{project_id:'Judge',is_primary_worktree:true}]}]);
    if(path==='/v1/task-submissions') {
      const {task}=await req.json();assert.equal(task.payload.args.at(-1),'scope:'+project);
      return Response.json({created:true,task:{task_id:'task_s'+(++count).toString(16).padStart(32,'0')}});
    }
    return Response.json({state:running?'running':'succeeded'});
  };
  const route=req=>applicationRoute(req,env,cfg,forward);
  const call=(path,body,h=headers)=>route(new Request(hub+'/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...h},body:body?JSON.stringify(body):undefined}));
  t.mock.method(globalThis,'fetch',(url,init)=>route(new Request(url,init)));
  const offer=challenge(hub,[policy],{project,workspace,limit:1});
  const request={code:offer.code,scope:'application',permanent:true};
  assert.equal((await call('authorize',{...request,permanent:false})).status,403);
  assert.equal((await call('authorize',request,{})).status,403);
  assert.equal((await call('authorize',request)).status,200);
  const credential=await offer.exchange(),auth={Authorization:'Bearer '+credential.token};
  assert.equal(await offer.exchange(),null);
  assert.equal((await call('authorize',request)).status,409);
  const task={title:'Orch · isolated evaluation',project_id:'Judge',pinned_node_id:'pc',affinity:'pin_local_only',
    requires_approval:true,max_retries:0,retry_on_disconnect:false,timeout_secs:7200,payload:{kind:'build_test',command:policy.nodeBinary,
      args:['task.mjs','a'.repeat(32)+'.0.1.'+now+'.'+'b'.repeat(64),'abc'],env:{}}};
  const submit=(v=task)=>call('v1/task-submissions',{action:'submit',key:crypto.randomUUID().replaceAll('-',''),task:v},auth);
  assert.equal((await submit({...task,pinned_node_id:'pc2'})).status,403);
  for(let i=0;i<100;i++) {
    const path='v1/tasks/'+(await (await submit()).json()).task.task_id;
    if(i===1){assert.equal((await call(path+'/approve',{approved:true},auth)).status,429);running=false;}
    assert.equal((await call(path+'/approve',{approved:true},auth)).status,200);
    if(i===0){
      assert.equal((await (await call(path,null,auth)).json()).state,'running');
      await grant(env,'session',sid,'clear');now+=3660000;
      assert.ok(now>expires);assert.equal((await call('session',null,auth)).status,200);
      assert.equal((await (await call(path+'?wait=1',null,auth)).json()).state,'running');
    }
    assert.equal((await call(path,null,auth)).status,200);
  }
  const put=async()=> (await (await call('objects',{opaque:'ciphertext'},auth)).json()).capability;
  const read=cap=>call('objects',null,{Authorization:'Bearer '+cap});
  const cap=await put();assert.equal((await read(cap)).status,200);assert.equal((await read(cap)).status,401);
  const old=await put();await login();
  const session=await (await call('session',null,auth)).json();
  const wake={Authorization:'Bearer '+session.wake};
  assert.equal((await call('session',null,wake)).status,401);
  const watch=await (await call('watch',{},auth)).json();
  const waiting=call('watch',watch,auth);
  assert.equal((await call('notify',{},wake)).status,200);
  assert.notEqual((await (await waiting).json()).cursor,watch.cursor);
  const cached='cache/'+'a'.repeat(64);
  const cacheResponse=await route(new Request(hub+'/'+cached,{method:'POST',headers:auth,body:'encrypted'}));
  assert.ok((await cacheResponse.json()).stored);
  assert.equal((await (await call(cached,null,auth)).json()).value,'encrypted');
  const transfer={Authorization:'Bearer '+await put(),'X-Transfer-Id':random()};
  const bytes=await (await call('objects',null,transfer)).text();
  assert.equal((await call('objects',null,{Authorization:transfer.Authorization})).status,401);
  assert.equal((await call('objects',null,{...transfer,'X-Transfer-Id':random()})).status,401);
  assert.equal((await call('objects',null,{...transfer,Range:'bytes=2-3'})).status,416);
  const part=await call('objects',null,{...transfer,Range:'bytes=7-'});
  assert.equal(part.status,206);assert.equal(await part.text(),bytes.slice(7));
  assert.equal((await call('objects/finish',{},transfer)).status,200);
  assert.equal((await call('objects',null,transfer)).status,401);
  const other=challenge(hub,[policy],{project:crypto.randomUUID(),workspace,limit:1});
  assert.equal((await call('authorize',{...request,code:other.code})).status,200);
  const foreign={Authorization:'Bearer '+(await other.exchange()).token};
  assert.equal((await (await call(cached,null,foreign)).json()).value,null);
  const first='v1/tasks/task_s'+'1'.padStart(32,'0');
  assert.equal((await call(first,null,foreign)).status,403);
  assert.equal((await call(first+'/events?after_seq=0&limit=64',null,foreign)).status,403);
  assert.equal((await call(first+'/cancel',{},foreign)).status,403);
  const [row]=await (await call('list',{})).json();assert.ok(!row.key && row.enabled);
  assert.equal((await call('revoke',{project,revision:random()})).status,409);
  assert.equal((await call('revoke',{project,revision:row.revision})).status,200);
  assert.equal((await call('session',null,auth)).status,401);assert.equal((await read(old)).status,401);
  assert.equal((await call('notify',{},wake)).status,401);
  assert.equal((await call(cached,null,auth)).status,401);
  assert.equal((await call('session',null,foreign)).status,200);
});
