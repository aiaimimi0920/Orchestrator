'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const net=require('node:net');
const {createClient}=require('./sdk.cjs');
const {sha}=require('./io.cjs');
const scheduler=require('./scheduler.cjs');
const {decode,frame}=require('./edge-native.cjs');
const {dispatch,deliver}=require('./extension/worker.js');

async function fixture(t,provider) {
  const dir=await fs.mkdtemp(join(tmpdir(),'orch-demand-'));
  const base=process.platform==='win32'?'LOCALAPPDATA':'HOME',prior=process.env[base];
  process.env[base]=dir;t.after(()=>{process.env[base]=prior;});
  const root=join(dir,'queue'),store=join(scheduler.home(),'..','sessions');
  await fs.mkdir(root,{mode:0o700});await fs.mkdir(store,{mode:0o700,recursive:true});
  const pin=`orch-cloud-${provider}-${'1'.repeat(32)}-${randomUUID()}`;
  const b={node_id:pin,thread:randomUUID(),origin:'https://fixture.invalid',workspace:'a'.repeat(64),launcher:sha('launcher'),binary:sha('binary')};
  await fs.writeFile(join(store,'bindings.json'),JSON.stringify([b]),{mode:0o600});
  const source=join(dir,'main.rs');await fs.writeFile(source,'fn main(){}');
  const f={root,dir,b,pin,store,source,opts:{pin,release:true},actions:[],sends:0};
  const baseline=Date.now()-120000,id='task_s'+'1'.repeat(32),outputs=[];
  let task,approved,key;
  const request=async(path,body)=>{
    const online=!!f.sends,seen=online?Date.now():baseline;
    if(path==='/v1/nodes') return [{node_id:pin,online,last_heartbeat_ms:seen,os:'linux',tags:['cpu','rustc','arch:x86_64'],
      workspaces:[{project_id:'build'}],metrics:{cpu_usage_pct:10,free_mem_mib:1024,free_disk_gib:8,max_concurrency:2,active_tasks:0}}];
    if(path==='/v1/builds') return {cloud_nodes:[{node_id:pin,joined:online,status:online?'ready':'offline'}]};
    if(body?.action==='status') return [{id:pin,mode:online?'active':'offline',seen,sync:2,cents:10,session:online?'a'.repeat(32):null,outputs}];
    f.actions.push(body?.action??path);
    if(body?.action==='project_missing') return {missing:[]};
    if(body?.action==='stage') return {digest:body.digest};
    if(body?.action==='project_status') return {digest:body.digest,state:'cached'};
    if(body?.action==='submit') {
      key=body.key;task={task_id:id,state:'awaiting_approval',req:{...body.task,resource_leases:[],depends_on:[],target_kind:'direct_node'}};
      return {key,created:true,task};
    }
    if(body?.action==='collect') {outputs.push({task:id,name:'build-'+key});return {pending:true};}
    if(body?.action==='read') return body.idx===0?{data:'YWJj'}:{name:'build-'+key,parts:1,size:3,hash:sha('abc')};
    if(path.endsWith('/approve')) {approved=true;return {...task,state:'queued'};}
    if(path.includes('/events?')) return [{seq:7,task_id:id,stream:'system',message:`Started on node '${pin}'`}];
    if(path==='/v1/tasks/'+id) return !approved?task:{...task,state:'succeeded',assigned_node_id:pin,exit_code:0,created_at_ms:1,updated_at_ms:4};
    throw Error('unexpected '+path);
  };
  f.transport={origin:b.origin,workspace:b.workspace,request};f.client=createClient(f.transport);
  f.plan=await f.client.reviewDemand(dir,f.opts);
  return f;
}

async function until(read) {
  const end=Date.now()+15000;
  while(Date.now()<end) {const value=await read();if(value) return value;await delay(60);}
  throw Error('timeout');
}
for(const provider of ['antigravity_remote','muse_vm','codex_cloud']) test(`queue → ${provider} → same node → verified refetch`,async t=>{
  const f=await fixture(t,provider),{b,root,plan}=f;
  assert.equal(plan.state,'offline');assert.equal(f.sends,0);
  const sessionHost={
    async readThread({hostId,threadId,includeTurns}) {
      assert.equal(includeTurns,false);assert.equal(hostId,'durable');assert.equal(threadId,b.thread);
      f.reads=(f.reads??0)+1;
      return {thread:{id:threadId,hostId,kind:'codex',status:{type:'idle'}}};
    },
    async sendMessageToThread({threadId,prompt}) {
      assert.equal(threadId,b.thread);assert.ok(prompt.includes(f.pin));f.sends++;return {threadId,turnId:'turn'};
    }
  };
  const service=await scheduler.serve({root,authorize:async()=>f.transport,sessionHost});
  t.after(async()=>{service.close();await service.closed;});
  await assert.rejects(scheduler.serve({root}),{code:'EADDRINUSE'});
  if(provider!=='codex_cloud') {
    const s=net.createConnection(await scheduler.address(root),()=>{scheduler.send(s,{op:'edge'});scheduler.send(s,{edgeProtocol:2});});
    scheduler.lines(s,e=>{
      assert.equal(e.thread,b.thread);assert.equal(e.provider,provider);
      if(e.inspect) {
        assert.equal(e.prompt,undefined);f.challenge=e.nonce;
        return scheduler.send(s,{accepted:true,nonce:e.nonce,thread:e.thread});
      }
      assert.ok(f.challenge && f.challenge!==e.nonce);assert.ok(e.prompt.includes(e.nonce));
      f.sends++;scheduler.send(s,{accepted:true,nonce:e.nonce,thread:e.thread});
    });
    await until(async()=>(await scheduler.rpc(root,{op:'status'})).edgeProtocol===2);
  }
  const submit=()=>scheduler.enqueue(root,f.dir,f.opts,plan.approval);
  assert.equal((await submit()).key,plan.key);await assert.rejects(submit(),{code:'EEXIST'});
  const result=await until(async()=>{
    const status=JSON.parse(await fs.readFile(join(root,plan.key,'status.json'),'utf8'));
    return status.completed && status;
  });
  assert.equal(result.state,'succeeded',result.error);assert.equal(f.sends,1);
  assert.equal(result.report.tasks[0].sha256,sha('abc'));assert.equal(result.report.startedSeq,7);
  assert.equal(result.recovery.beats.length,2);assert.equal(result.recovery.vendor,null);
  assert.equal(result.receipt.delivery,'accepted');assert.equal(result.receipt.nonce,result.recovery.nonce);
  if(provider==='codex_cloud') {assert.equal(f.reads,2);assert.equal(result.receipt.turnId,'turn');}
  else assert.equal(result.receipt.turnId,undefined);
  assert.equal(f.actions.filter(a=>a==='submit').length,1);assert.equal(f.actions.filter(a=>a==='read').length,4);
  assert.equal((await scheduler.rpc(root,{op:'stop'})).draining,true);await service.closed;
});

test('durable inspection and a busy original thread never consume a wake or send',async t=>{
  const f=await fixture(t,'codex_cloud'),{root,pin,plan,b}=f;
  let mode='idle',reads=0,sends=0;
  const sessionHost={
    async readThread(args) {
      assert.deepEqual(args,{hostId:'durable',threadId:b.thread,includeTurns:false});reads++;
      if(mode==='error') throw Error('private host details');
      return {thread:{hostId:'durable',id:b.thread,kind:'codex',status:{type:mode}}};
    },
    async sendMessageToThread(){sends++;}
  };
  const service=await scheduler.serve({root,authorize:async()=>f.transport,sessionHost});
  t.after(async()=>{service.close();await service.closed;});
  const inspect=()=>scheduler.rpc(root,{op:'inspect',pin});
  assert.equal((await inspect()).sent,false);
  mode='error';await assert.rejects(inspect(),/^Error: 无法核对 durable 原线程，未发送$/);
  mode='active';await scheduler.enqueue(root,f.dir,f.opts,plan.approval);
  const result=await until(async()=>{
    const status=JSON.parse(await fs.readFile(join(root,plan.key,'status.json'),'utf8'));
    return status.completed && status;
  });
  assert.match(result.error,/未确认空闲/);assert.equal(result.nonce,undefined);
  assert.equal(reads,3);assert.equal(sends,0);assert.deepEqual(await fs.readdir(f.store),['bindings.json']);
  assert.deepEqual(f.actions,[]);
});

test('no bridge or invalid approval does not consume a wake; unconfirmed delivery cannot be replayed',async t=>{
  const f=await fixture(t,'antigravity_remote'),params={approval:f.plan.approval,out:f.root};
  await assert.rejects(f.client.buildDemand(f.dir,f.opts,params),/投递宿主/);
  await assert.rejects(f.client.reviewDemand(f.dir,{...f.opts,release:false},params.approval),/已变化/);
  assert.deepEqual(await fs.readdir(f.store),['bindings.json']);
  let calls=0,checks=0,nonce;
  const c=createClient(f.transport,{sessionHost:{preflight:async()=>{checks++;},
    dispatch:async e=>{calls++;nonce=e.nonce;return {accepted:true,nonce:e.nonce,thread:randomUUID()};}}});
  await assert.rejects(c.buildDemand(f.dir,f.opts,params),/未确认/);
  await assert.rejects(c.reviewDemand(f.dir,f.opts),err=>err.message.includes(nonce) && err.message.includes('勿重放'));
  await assert.rejects(c.buildDemand(f.dir,f.opts,params),/勿重放/);
  assert.equal(checks,1);assert.equal(calls,1);assert.deepEqual(f.actions,[]);
});

test('source drift after wake blocks distribution',async t=>{
  const f=await fixture(t,'muse_vm');
  const c=createClient(f.transport,{sessionHost:{dispatch:async e=>{
    f.sends++;await fs.writeFile(f.source,'fn main(){panic!()}');return {accepted:true,nonce:e.nonce,thread:e.thread};
  }}});
  await assert.rejects(c.buildDemand(f.dir,f.opts,{approval:f.plan.approval,out:f.root}),/未上传/);
  assert.deepEqual(f.actions,[]);
});

test('native receipts are framed, bounded and never arbitrary commands',()=>{
  const msg={thread:randomUUID(),nonce:randomUUID(),accepted:true},data=frame(msg),values=[];
  const receive=decode(m=>values.push(m));
  receive(data.subarray(0,3));receive(Buffer.concat([data.subarray(3),data]));assert.deepEqual(values,[msg,msg]);
  assert.throws(()=>receive(frame({...msg,op:'stop'})),/invalid receipt/);
  assert.throws(()=>receive(frame({...msg,accepted:false,reason:'private text'})),/invalid receipt/);
  const blocked={...msg,accepted:false,reason:'frozen'};decode(m=>assert.deepEqual(m,blocked))(frame(blocked));
  decode(m=>assert.equal(m.edgeProtocol,2))(frame({edgeProtocol:2}));
  assert.throws(()=>decode(()=>{})(frame({edgeProtocol:2,op:'stop'})),/invalid receipt/);
  assert.throws(()=>decode(()=>{})(Buffer.alloc(4,255)),/invalid length/);
});

test('native host child uses stdin/stdout framing and exits on disconnect',{timeout:10000},async t=>{
  const base=await fs.mkdtemp(join(tmpdir(),'orch-messaging-'));
  const root=join(base,process.platform==='win32'?'OrchCompute':'.orch-compute','scheduler');
  await fs.mkdir(root,{recursive:true,mode:0o700});
  const service=await scheduler.serve({root});
  t.after(async()=>{service.close();await service.closed;});
  const child=require('node:child_process').spawn(process.execPath,[join(__dirname,'edge-native.cjs')],{
    windowsHide:true,env:{...process.env,LOCALAPPDATA:base,HOME:base},stdio:['pipe','pipe','pipe']});
  const finished=require('node:events').once(child,'exit');
  child.stdin.write(frame({edgeProtocol:2}));
  await until(async()=>(await scheduler.rpc(root,{op:'status'})).edgeProtocol===2);
  child.stdin.end(frame({op:'stop'}));
  await finished;
  await until(async()=>(await scheduler.rpc(root,{op:'status'})).edge===false);
  assert.equal((await scheduler.rpc(root,{op:'status'})).edgeProtocol,null);
  assert.equal((await scheduler.rpc(root,{op:'status'})).running,true);
});

for(const ag of [true,false]) test(`isolated ${ag?'Antigravity':'Muse'} composer sends exactly once and requires a receipt`,async()=>{
  const e={nonce:randomUUID(),node_id:'bound-node',provider:ag?'antigravity_remote':'muse_vm',
    url:'https://fixture.invalid/path',expires:Date.now()+10000,prompt:'fixed message'};
  let clicks=0;
  class Textarea {
    set value(v){this.text=v;} get value(){return this.text??'';}
    focus(){document.activeElement=this;} dispatchEvent(){} getClientRects(){return [1];} getAttribute(){return null;}
  }
  const box=new Textarea();box.innerText='';
  const button={getClientRects:()=>[1],getAttribute:k=>k==='aria-label'?(ag?'Send message':'Send'):null,
    click(){assert.equal(ag?box.innerText:box.value,e.prompt);clicks++;box.innerText=box.value='';document.body.innerText+=e.nonce;}};
  const document={body:{innerText:e.node_id},querySelectorAll:s=>s.startsWith('button')?[button]:s.includes('Message')?[box]:[],
    execCommand(cmd,_,v){assert.equal(cmd,'insertText');box.innerText=v;return true;}};
  const run=()=>require('node:vm').runInNewContext(`(${deliver})(e)`,{location:{href:e.url},document,URL,HTMLTextAreaElement:Textarea,
    Event,e,getComputedStyle:()=>({visibility:'visible'})});
  e.inspect=true;delete e.prompt;
  assert.ok(await run());assert.equal(document.activeElement,undefined);assert.equal(clicks,0);
  box.innerText=box.value='private';assert.equal(await run(),'draft');assert.equal(clicks,0);
  box.innerText=box.value='';delete e.inspect;e.prompt='fixed message';
  assert.ok(await run());await assert.rejects(run(),/blocked/);assert.equal(clicks,1);
});

test('extension blocks duplicate tabs, other URLs and a nonempty draft before mutation',async()=>{
  const thread=randomUUID(),nonce=randomUUID(),project=randomUUID(),node_id=`orch-cloud-antigravity_remote-${'a'.repeat(32)}-${project}`;
  const e={provider:'antigravity_remote',node_id,thread,nonce,url:`https://antigravity.google.com/remote/${thread}?project=${project}`,
    expires:Date.now()+30000,prompt:`Orch 原机重连验收 ${nonce}。${node_id}`};
  assert.equal(await dispatch(e,{tabs:{query:async()=>[{},{}]}}),false);
  assert.equal(await dispatch({...e,url:'https://example.invalid/'}),false);
  const inspect={...e,inspect:true};delete inspect.prompt;
  assert.equal(await dispatch(inspect,{tabs:{query:async()=>[{},{}]}}),'duplicate');
  assert.equal(await dispatch(inspect,{tabs:{query:async()=>[{id:2}],get:async()=>({frozen:true})}}),'frozen');
  let created=false;
  assert.ok(await dispatch(inspect,{tabs:{query:async()=>created?[{id:1}]:[],get:async()=>({url:e.url,status:'complete'})},
    windows:{create:async opts=>{assert.deepEqual(opts,{focused:false,url:e.url});created=true;return {tabs:[{id:1}]};}},
    scripting:{executeScript:async({args})=>{assert.equal(args[0].prompt,undefined);return [{frameId:0,result:true}];}}}));
  const context={location:{href:e.url},URL,document:{body:{innerText:node_id},querySelectorAll:s=>s.includes('combobox')?
    [{innerText:'draft',getClientRects:()=>[1]}]:[]},getComputedStyle:()=>({visibility:'visible'})};
  await assert.rejects(require('node:vm').runInNewContext(`(${deliver})(e)`,{...context,e}),/blocked/);
});

test('failed Edge readiness never takes the offline claim or sends a prompt',async t=>{
  const f=await fixture(t,'antigravity_remote'),{root,pin,plan}=f;
  const service=await scheduler.serve({root,authorize:async()=>f.transport});
  t.after(async()=>{service.close();await service.closed;});
  const s=net.createConnection(await scheduler.address(root),()=>scheduler.send(s,{op:'edge'}));
  let checks=0;
  scheduler.lines(s,e=>{
    assert.equal(e.inspect,true);assert.equal(e.prompt,undefined);checks++;
    scheduler.send(s,{accepted:false,nonce:e.nonce,thread:e.thread,reason:'draft'});
  });
  await until(async()=>(await scheduler.rpc(root,{op:'status'})).edge);
  await assert.rejects(scheduler.rpc(root,{op:'inspect',pin}),/重新加载/);
  scheduler.send(s,{edgeProtocol:2});
  await until(async()=>(await scheduler.rpc(root,{op:'status'})).edgeProtocol===2);
  await assert.rejects(scheduler.rpc(root,{op:'inspect',pin}),/draft/);
  await scheduler.enqueue(root,f.dir,f.opts,plan.approval);
  const result=await until(async()=>{
    const status=JSON.parse(await fs.readFile(join(root,plan.key,'status.json'),'utf8'));
    return status.completed && status;
  });
  assert.match(result.error,/draft/);assert.equal(result.nonce,undefined);assert.equal(checks,2);
  assert.deepEqual(await fs.readdir(f.store),['bindings.json']);assert.deepEqual(f.actions,[]);
});
