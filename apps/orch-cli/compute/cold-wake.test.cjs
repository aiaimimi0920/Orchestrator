'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createClient}=require('./sdk.cjs');
const {coldWake}=require('./cold-wake.cjs');
const {sha}=require('./io.cjs');

let serial=0;
function fixture(provider='codex_cloud') {
  const origin='https://hub.example',workspace='1'.repeat(64),instance='machine-'+(++serial);
  const pin=`orch-cloud-${provider}-${'2'.repeat(32)}-build`,session='3'.repeat(32);
  const node={node_id:pin,last_heartbeat_ms:Date.now()-120000,online:false,os:'linux',workspaces:[{project_id:'build'}],
    tags:['cpu','rustc','arch:x86_64'],metrics:{free_mem_mib:64,free_disk_gib:4,cpu_usage_pct:0,max_concurrency:1,active_tasks:0}};
  const unit={node_id:pin,joined:false,status:'offline'};
  const row={id:pin,mode:'offline',seen:node.last_heartbeat_ms,sync:2,outputs:[],cents:4,minutes:30};
  const state={instance,state:'paused',revision:'boot-1'},requests=[],abort=new AbortController();
  let reads=0;
  const transport={origin,workspace,signal:abort.signal,async request(path,body){
    if(path==='/v1/nodes') {
      if(node.online) {node.last_heartbeat_ms=row.seen=Date.now();if(++reads===2) transport.onSecond?.();}
      return [node];
    }
    if(path==='/v1/builds') return {cloud_nodes:[unit]};
    assert.equal(path,'/v1/cloud-control');assert.deepEqual(body,{action:'status'});return [row];
  }};
  function online() {
    Object.assign(state,{state:'running',revision:'boot-2',operation:'receipt-1'});
    Object.assign(row,{mode:'active',session});node.online=true;Object.assign(unit,{joined:true,status:'ready'});
  }
  const coldAdapter={origin,workspace,node_id:pin,provider,instance,async inspect(){return state;},
    async start(target,options){requests.push({target,options});online();return {instance,operation:state.operation,accepted:true};}};
  const client=createClient(transport,{coldAdapter});
  return {client,pin,session,transport,coldAdapter,state,node,row,requests,online,abort};
}

test('built-in drivers cannot start a VM; grants and hub bindings are not private drivers',async()=>{
  assert.throws(()=>coldWake('constructor'),/unknown_cloud_provider/);
  for(const p of ['codex_cloud','antigravity_remote','muse_vm']) {
    const {transport,row,pin,coldAdapter}=fixture(p);
    row.resumable=true;
    const plain=createClient({...transport,lifecycle:pin});
    const g=(await plain.cloudStatus()).find(g=>g.provider===p);
    assert.equal(g.coldWake.status,'manual_required');assert.equal(g.devices[0].recovery,'hub_owner');
    await assert.rejects(plain.coldStart(pin),/未登记/);
    for(const k of ['origin','workspace','node_id','provider','instance']) {
      const wrong=createClient(transport,{coldAdapter:{...coldAdapter,[k]:''}});
      await assert.rejects(wrong.coldStart(pin),/未登记/);
    }
  }
});

test('requires stopped original and clean managed offline state, never standby or eval',async()=>{
  for(const change of [f=>f.state.instance='other',f=>f.state.state='running',f=>f.row.mode='standby',
    f=>f.row.outputs.push({state:'pending'}),f=>f.node.tags.push('loom-eval-v1:private'),f=>f.row.sync=1,
    f=>f.row.minutes=1,f=>f.row.recovering=true,f=>f.row.intent='wake']) {
    const f=fixture();change(f);await assert.rejects(f.client.coldStart(f.pin));assert.equal(f.requests.length,0);
  }
});

test('review binds vendor revision, quote and prior heartbeat; cancellation stops before dispatch',async()=>{
  for(const change of [f=>f.state.revision='new',f=>f.state.startCents=10,f=>f.state.operation='changed',
    f=>f.row.cents++,f=>f.node.last_heartbeat_ms++,f=>f.abort.abort()]) {
    const f=fixture(),plan=await f.client.coldStart(f.pin);change(f);
    await assert.rejects(f.client.coldStart(f.pin,plan),/重新核准|aborted/);assert.equal(f.requests.length,0);
  }
});

test('ambiguous acceptance cannot leak credentials or replay, even through another client',async()=>{
  const {client,transport,coldAdapter,pin}=fixture();let starts=0;
  coldAdapter.start=async()=>{starts++;throw Error('private detail');};
  const plan=await client.coldStart(pin);
  await assert.rejects(client.coldStart(pin,plan),{message:'厂商启动结果不明，勿重放'});
  await assert.rejects(createClient(transport,{coldAdapter}).coldStart(pin,plan),/已请求启动/);assert.equal(starts,1);
});

test('a stale operation or mismatched start receipt cannot certify a vendor transition',async()=>{
  for(const change of [{accepted:false},{instance:'another'},{operation:''},{operation:'old'}]) {
    const {client,pin,state,coldAdapter}=fixture();
    state.operation='old';
    coldAdapter.start=async()=>({accepted:true,instance:state.instance,operation:'new',...change});
    const plan=await client.coldStart(pin);
    await assert.rejects(client.coldStart(pin,plan),/回执不匹配/);
  }
});

test('aborting a pending external call unblocks the client without issuing a second start',async()=>{
  const {client,pin,coldAdapter,abort}=fixture();
  const plan=await client.coldStart(pin);let starts=0;
  coldAdapter.start=(_,{signal})=>{
    starts++;abort.abort();assert.ok(signal.aborted);return new Promise(()=>{});
  };
  await assert.rejects(client.coldStart(pin,plan),{name:'AbortError'});assert.equal(starts,1);
});

test('vendor proof requires running revision, same operation and same launcher across two heartbeats',async()=>{
  await Promise.all(['success','operation','revision','instance','launcher','watch'].map(async mode=>{
    const {transport,client,pin,state,row,session,requests,online}=fixture('muse_vm');
    const instance=state.instance;
    transport.onSecond=()=>{
      if(mode==='launcher') row.session='4'.repeat(32);
      if(mode==='operation') state.operation='another';
      if(mode==='revision') state.revision='boot-1';
      if(mode==='instance') state.instance='other';
    };
    if(mode==='watch') {
      const result=await client.watchReconnect(pin,online);
      assert.equal(result.vendor,null);assert.equal(requests.length,0);return;
    }
    const plan=await client.coldStart(pin);assert.equal(requests.length,0);
    const result=client.coldStart(pin,plan);
    if(mode!=='success') return assert.rejects(result,/原启动器|厂商原实例/);
    const proof=await result;
    assert.equal(requests.length,1);assert.equal(requests[0].options.revision,'boot-1');
    assert.match(requests[0].options.idempotencyKey,/^[a-f0-9]{64}$/);
    assert.equal(proof.vendor.instanceHash,sha(instance));assert.equal(proof.launcherHash,sha(session));
    assert.equal(proof.vendor.operationHash,sha('receipt-1'));assert.ok(proof.beats[1]>proof.beats[0]);
    for(const secret of [instance,session,'receipt-1']) assert.ok(!JSON.stringify(proof).includes(secret));
  }));
});
