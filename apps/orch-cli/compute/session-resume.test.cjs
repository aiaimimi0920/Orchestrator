'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtemp,readdir,utimes}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {resume,target,checkUnclaimed}=require('./session-resume.cjs');
const {sessionDispatch}=require('./session-host.cjs');
const {createClient}=require('./sdk.cjs');

async function fixture(name='codex_cloud') {
  const origin='https://hub.example',workspace='b'.repeat(64),project=randomUUID();
  const pin=`orch-cloud-${name}-${'1'.repeat(32)}-${project}`,thread=randomUUID();
  const b={origin,workspace,node_id:pin,thread,binary:'c'.repeat(64),launcher:'d'.repeat(64)};
  const node={node_id:pin,last_heartbeat_ms:Date.now()-120000,online:false,os:'linux',workspaces:[{project_id:'build'}],
    tags:['cpu','rustc','arch:x86_64'],metrics:{free_mem_mib:64,free_disk_gib:4,cpu_usage_pct:0,max_concurrency:1,active_tasks:0}};
  const unit={node_id:pin,joined:false,status:'offline'};
  const row={id:pin,mode:'offline',seen:node.last_heartbeat_ms,sync:2,outputs:[],cents:null,minutes:null};
  const abort=new AbortController(),dir=await mkdtemp(join(tmpdir(),'orch-session-'));
  const tr={origin,workspace,signal:abort.signal,async request(path,body){
    if(path==='/v1/nodes') {if(node.online) node.last_heartbeat_ms=row.seen=Date.now();return [node];}
    if(path==='/v1/builds') return {cloud_nodes:[unit]};
    assert.equal(path,'/v1/cloud-control');assert.deepEqual(body,{action:'status'});return [row];
  }};
  function online(){node.online=true;Object.assign(row,{mode:'active',session:'3'.repeat(32)});Object.assign(unit,{joined:true,status:'ready'});}
  return {b,pin,dir,tr,abort,online,row,project,run:opts=>resume(tr,pin,b,{dir,...opts})};
}

test('strict operator bindings, preview never claims, no implicit host or standby dispatch',async()=>{
  const f=await fixture('antigravity_remote');
  assert.equal(target(f.tr,f.pin,f.b).url,`https://antigravity.google.com/remote/${f.b.thread}?project=${f.project}`);
  for(const k of ['origin','workspace','thread','node_id','launcher','binary'])
    assert.throws(()=>target(f.tr,f.pin,{...f.b,[k]:f.b[k]+'?override'}),/绑定/);
  assert.equal((await f.run()).state,'offline');
  assert.throws(()=>createClient(f.tr).resumeSession(f.pin),/宿主/);
  f.row.mode='standby';await assert.rejects(f.run({dispatch:assert.fail}),/离线/);
  assert.deepEqual(await readdir(f.dir),[]);
});

test('concurrent dispatch and ambiguous responses fail closed across instances',async()=>{
  const f=await fixture();let calls=0;
  const dispatch=async e=>{calls++;return {accepted:true,thread:e.thread,nonce:'not-this-request'};};
  const results=await Promise.allSettled([f.run({dispatch}),f.run({dispatch})]);
  assert.equal(calls,1);assert.ok(results.every(r=>r.status==='rejected' && /勿重放/.test(r.reason.message)));
  await assert.rejects(f.run({dispatch}),/已发起/);assert.equal(calls,1);
});

test('abort stops uncertain dispatch, no relay secrets or retry',async()=>{
  const f=await fixture();
  await assert.rejects(f.run({dispatch:()=>{f.abort.abort();return new Promise(()=>{});}}),{name:'AbortError'});
  const g=await fixture();await assert.rejects(g.run({dispatch:()=>{throw Error('secret');}}),/^Error: 未确认原会话受理，勿重放$/);
});

test('an attested terminal exit permits one fresh handoff only for that expired original claim',async()=>{
  const f=await fixture('muse_vm');let prior,sends=0;
  await assert.rejects(f.run({handoff:e=>{prior=e.nonce;throw Error('blocked');}}),/blocked/);
  const opts={afterExit:prior,handoff:e=>{assert.notEqual(e.nonce,prior);sends++;throw Error('sent');}};
  await assert.rejects(f.run({...opts,afterExit:randomUUID()}),/不符/);
  await assert.rejects(f.run(opts),/尚未结束/);
  await assert.rejects(f.run({afterExit:prior,dispatch:assert.fail}),/显式交接/);
  const [file]=await readdir(f.dir);await utimes(join(f.dir,file),1,1);
  const results=await Promise.allSettled([f.run(opts),f.run(opts)]);
  assert.equal(sends,1);assert.ok(results.some(r=>/勿重放/.test(r.reason.message)));
  assert.equal((await readdir(f.dir)).length,2);
  await assert.rejects(checkUnclaimed(f.dir,f.tr,f.pin,f.row.seen),err=>err.message.includes('勿重放') && !err.message.includes(prior));
  await checkUnclaimed(f.dir,f.tr,f.pin,f.row.seen+1);
  await assert.rejects(f.run({handoff:assert.fail}),/勿重放/);
});

test('durable thread must be idle and exact before a single send',async()=>{
  const f=await fixture(),e={...target(f.tr,f.pin,f.b),expires:Date.now()+60000};let sends=0;
  const live={kind:'codex',hostId:'durable',id:e.thread,status:{type:'idle'}};
  const host={readThread:async()=>({thread:live}),sendMessageToThread:async()=>{sends++;return {};}};
  for(const edit of [{id:randomUUID()},{status:{type:'active'}},{hostId:'local'}]) {
    const dispatch=sessionDispatch({...host,readThread:async()=>({thread:{...live,...edit}})});
    await assert.rejects(dispatch(e,f.tr.signal),/空闲/);
  }
  assert.equal(sends,0);await assert.rejects(sessionDispatch(host)(e,f.tr.signal),/受理/);assert.equal(sends,1);
});

function browser(e,online,mode) {
  const ag=e.provider==='antigravity_remote',send=ag?'Send message':'Send';
  const state={url:e.url,draft:mode==='draft'?'other':'',sent:0,paused:mode==='paused'};
  const box={count:()=>1,isVisible:()=>true,isEnabled:()=>true,evaluate:fn=>fn({innerText:state.draft}),
    fill:text=>{state.draft=mode==='partial'?text.slice(1):text;if(mode==='redirect')state.url+='&other=1';},waitFor:()=>{}};
  const page={url:()=>state.url,getByRole(kind,{name}={}){
    if(kind===(ag?'combobox':'textbox') && name===(ag?'Message input':'Message')) return box;
    const present=name===send || (name==='Resume environment' && state.paused) || (mode==='gate' && name instanceof RegExp && name.test('Allow once'));
    return {count:()=>Number(present),isVisible:()=>present,isEnabled:()=>present,waitFor:()=>{},click:()=>{
      if(name==='Resume environment') {state.paused=false;return;}
      assert.equal(name,send);assert.match(state.draft,/timeout -s INT -k 12 210/);
      state.sent++;state.draft='';online();
    }};
  },getByText:()=>({count:()=>state.sent,first:()=>({waitFor:()=>assert.equal(state.sent,1)})})};
  return {state,dispatch:sessionDispatch({originalPage:async()=>page})};
}

test('no UI send on redirect, permission gate, partial text or preexisting draft',async()=>{
  for(const name of ['muse_vm','antigravity_remote']) {
    const f=await fixture(name),e={...target(f.tr,f.pin,f.b),expires:Date.now()+60000,prompt:'test'};
    for(const mode of ['draft','gate','partial','redirect']) {
      const {dispatch,state}=browser(e,assert.fail,mode);
      await assert.rejects(dispatch(e,f.tr.signal));assert.equal(state.sent,0);
      if(mode==='draft') assert.equal(state.draft,'other');
    }
  }
});

test('three host routes and one-way handoff require two beats, never claim a vendor start',async()=>{
  await Promise.all(['antigravity_remote','muse_vm','codex_cloud','handoff'].map(async name=>{
    const f=await fixture(name==='handoff'?'codex_cloud':name),thread=f.b.thread;
    const {state,dispatch}=browser(target(f.tr,f.pin,f.b),f.online,name==='antigravity_remote'?'paused':'normal');
    const durable=sessionDispatch({readThread:async()=>({thread:{id:thread,hostId:'durable',kind:'codex',status:{type:'idle'}}}),
      sendMessageToThread:async a=>{assert.equal(a.threadId,thread);assert.equal(a.hostId,'durable');assert.ok(a.prompt.includes(f.pin));
        f.online();return {threadId:thread,turnId:randomUUID()};}});
    const result=await f.run(name==='handoff'?{handoff:f.online}:{dispatch:name==='codex_cloud'?durable:dispatch});
    assert.equal(result.delivery,name==='handoff'?'unverified':'accepted');assert.equal(result.vendor,null);
    assert.equal(result.state,'ready');assert.ok(result.beats[1]>result.beats[0]);assert.ok(!JSON.stringify(result).includes(thread));
    if(['antigravity_remote','muse_vm'].includes(name)) {assert.equal(state.sent,1);assert.equal(state.paused,false);}
  }));
});
