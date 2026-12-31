'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtemp}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createClient}=require('./sdk.cjs');
const {verifyCloud}=require('./verify-cloud.cjs');

const dir=join(__dirname,'probe');
const pin=`orch-cloud-muse_vm-${'b'.repeat(32)}-secure-vm`;
const session='c'.repeat(32);
const opts={pin,wake:true,sleepAfter:true,budget:5};
function fixture() {
  const n={node_id:pin,online:false,last_heartbeat_ms:Date.now()-30000,os:'linux',tags:['cpu','rustc'],
    workspaces:[{project_id:'build'}],metrics:{max_concurrency:4,active_tasks:0,free_mem_mib:512,free_disk_gib:10,cpu_usage_pct:0}};
  const unit={node_id:pin,joined:false,status:'offline'};
  const row={id:pin,mode:'standby',seen:Date.now(),sync:2,standbySession:session,cents:5,minutes:10,outputs:[]};
  const f={n,unit,row,actions:[],online(){
    Object.assign(n,{online:true,last_heartbeat_ms:Date.now()});
    Object.assign(unit,{joined:true,status:'ready'});
    Object.assign(row,{mode:'active',session,standbySession:null});
  }};
  const transport={origin:'https://fixture.invalid',workspace:'a'.repeat(64),lifecycle:pin,request:async(path,b)=>{
    if(path==='/v1/nodes') return [structuredClone(n)];
    if(path==='/v1/builds') return {cloud_nodes:[structuredClone(unit)]};
    if(b?.action==='status') return [structuredClone(row)];
    f.actions.push(b.action);
    assert.equal(path,'/v1/cloud-control');
    assert.deepEqual(b,{action:'warm',node_id:pin,session});
    return f.onWake();
  }};
  return Object.assign(f,{transport,client:createClient(transport)});
}

test('standby plans are read-only and fence the grant, price, launcher and requested sleep',async()=>{
  const f=fixture(),{client,row}=f;
  const plan=await client.review(dir,opts);
  assert.deepEqual(plan.lifecycle,{wake:true,sleepAfter:true});
  assert.equal(plan.targets[0].node_id,pin);
  assert.ok(!JSON.stringify(plan).includes(session));
  await assert.rejects(createClient({...f.transport,lifecycle:undefined}).review(dir,opts),/单设备授权/);
  await assert.rejects(client.power('warm',pin+'2'),/单设备授权/);
  await assert.rejects(client.power('wake',pin),/只支持/);
  await assert.rejects(client.review(dir,{pin}),/在线设备不足/);
  const build=patch=>client.build(dir,{...opts,approval:plan.approval,...patch});
  await assert.rejects(build({sleepAfter:false}),/重新核准/);
  await assert.rejects(build({approval:plan.approval.replace(/\.\d+\./,'.1.')}),/失效/);
  row.standbySession='d'.repeat(32);await assert.rejects(build(),/重新核准/);
  row.cents=6;await assert.rejects(build(),/在线设备不足/);
  assert.deepEqual(f.actions,[]);
});

test('no cold wake, no implied permission from stale polls, no mixed evaluator',async()=>{
  const f=fixture();
  const status=async()=> (await f.client.cloudStatus())[2].devices[0].lifecycle;
  assert.deepEqual(await status(),{state:'standby',standbyLimitMinutes:15,next:'warm'});
  for(const [patch,next] of [[{mode:'offline',resumable:true},'confirm_resume'],[{mode:'reauth'},'reauthorize'],
    [{mode:'reclaimed'},'recover'],[{recovering:true},'wait'],[{intent:'wake'},'wait'],[{seen:Date.now()-46000},'reconnect_original']]) {
    const old={...f.row};Object.assign(f.row,patch);
    assert.equal((await status()).next,next);
    await assert.rejects(f.client.power('warm',pin));
    f.row.recovering=false;f.row.intent=null;f.row.resumable=false;Object.assign(f.row,old);
  }
  f.n.tags.push('loom-eval-v1:1:/usr/bin/node');
  await assert.rejects(f.client.review(dir,opts),/云编译节点/);
  assert.deepEqual(f.actions,[]);
});

test('a lost wake, rotated session or post-wake capacity change never sends source or repeats power',async()=>{
  for(const mode of ['lost','rotated','capacity','price','cancel']) {
    const f=fixture(),abort=new AbortController();
    const client=createClient({...f.transport,signal:abort.signal});
    const {approval}=await client.review(dir,opts);
    const out=await mkdtemp(join(tmpdir(),'orch-life-'));
    f.onWake=()=>{
      if(mode==='lost') throw Error('lost');
      f.online();
      if(mode==='rotated') f.row.session='e'.repeat(32);
      if(mode==='capacity') f.n.metrics.free_disk_gib=0;
      if(mode==='price') f.row.cents=4;
      if(mode==='cancel') abort.abort();
      return {accepted:true};
    };
    await assert.rejects(client.build(dir,{...opts,out,approval}),/未确认|变更|在线设备不足|重新核准|aborted/);
    assert.deepEqual(f.actions,['warm']);
  }
});

test('idempotent power and pending artifacts never interrupt active work',async()=>{
  const f=fixture();
  assert.equal((await f.client.power('sleep',pin)).changed,false);
  f.online();assert.equal((await f.client.power('warm',pin)).changed,false);
  f.n.metrics.active_tasks=1;await assert.rejects(f.client.power('sleep',pin),/未休眠/);
  f.n.metrics.active_tasks=0;f.row.outputs=[{state:'pending'}];
  await assert.rejects(f.client.power('sleep',pin),/未休眠/);
  assert.deepEqual(f.actions,[]);
});

test('lifecycle acceptance requires its own standby plan, even when another caller wins the wake race',async()=>{
  const f=fixture(),options={pin,rustc:true,lifecycle:true};
  f.n.tags.push('arch:x86_64');
  await assert.rejects(verifyCloud({...f.transport,lifecycle:undefined},options),/单设备授权/);
  const plan=await verifyCloud(f.transport,options);
  assert.deepEqual(plan.lifecycle,{wake:true,sleepAfter:true,requireStandby:true});
  assert.equal(JSON.stringify(plan).includes(session),false);
  const out=await mkdtemp(join(tmpdir(),'orch-cycle-'));
  const general={pin,wake:true,sleepAfter:true,arch:'x86_64',release:true};
  await assert.rejects(f.client.build(dir,{...general,out,approval:plan.approval}),/重新核准/);
  const plain=await f.client.review(dir,general);
  await assert.rejects(verifyCloud(f.transport,{...options,out,approval:plain.approval}),/重新核准/);
  let reads=0;
  const race={...f.transport,request(path,b){
    if(path==='/v1/nodes' && ++reads===3) f.online();
    return f.transport.request(path,b);
  }};
  await assert.rejects(verifyCloud(race,{...options,out,approval:plan.approval}),/被其他操作唤醒/);
  await assert.rejects(verifyCloud(f.transport,options),/须从原机待命开始/);
  assert.deepEqual(f.actions,[]);
});

test('post-wake verification must complete before any transfer and launcher changes are checked again',async()=>{
  for(const mode of ['cancel','rotate','failed']) {
    const f=fixture(),abort=new AbortController();
    const client=createClient({...f.transport,signal:abort.signal});
    const strict={...opts,requireStandby:true};
    const {approval}=await client.review(dir,strict);
    const out=await mkdtemp(join(tmpdir(),'orch-cycle-'));
    f.onWake=()=>{f.online();return {accepted:true};};
    await assert.rejects(client.build(dir,{...strict,out,approval,async afterWake(wake){
      assert.deepEqual(wake,{node_id:pin,state:'ready',changed:true});
      await Promise.resolve();
      if(mode==='cancel') abort.abort();
      if(mode==='rotate') f.row.session='e'.repeat(32);
      if(mode==='failed') throw Error('heartbeat failed');
    }}),/aborted|重新核准|heartbeat failed/);
    assert.deepEqual(f.actions,['warm']);
  }
});
