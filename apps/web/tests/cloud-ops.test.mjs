import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {boot} from './page.mjs';
import compute from '../src/compute-plan.cjs';

const remote='orch-cloud-codex_cloud-'+'c'.repeat(32)+'-default';
const sample=(id,cpu,mem=4096)=>({node_id:id,display_name:id,online:true,last_heartbeat_ms:100000,
  workspaces:[{project_id:'build'}],tags:['Rust'],metrics:{active_tasks:0,max_concurrency:2,cpu_usage_pct:cpu,free_mem_mib:mem,free_disk_gib:5}});
test('resource choice filters stale, pending, sleeping, mismatched and short-of-capacity targets',()=>{
  const {page,element}=boot();
  const a=sample('local',30),b=sample(remote,10),c=sample('stale',1);c.last_heartbeat_ms=1;
  const cloud=[{node_id:remote,status:'ready',joined:true}];
  const pick=(scope='all',ctrl=[],pool=cloud)=>page.rankDevices([a,b,c],pool,ctrl,'build',scope,{values:[80,1024,2,1],tags:['rust']},100000)?.node_id;
  assert.equal(pick(),remote);assert.equal(pick('local'),'local');assert.equal(pick('all',[],[]),'local');
  assert.equal(pick('cloud',[{id:remote,intent:'sleep'}]),undefined);
  b.metrics.active_tasks=2;assert.equal(pick(),'local');a.metrics.free_mem_mib=1023;assert.equal(pick(),undefined);
  page.restoreCapacity(['rust','orch:capacity:85:256:2:1']);
  assert.equal(element('max-cpu').value,'85');assert.deepEqual([...page.capacityTags()],['rust','orch:capacity:85:256:2:1']);
  element('min-slots').value='0';assert.throws(()=>page.capacityTags(),/资源/);
});

test('ranking never treats unknown cost as free or a standby record as live',()=>{
  const {page}=boot(),fast=sample(remote,2),cheap=sample(remote+'2',45);
  const cloud=[fast,cheap].map(n=>({node_id:n.node_id,joined:true,status:'ready'}));
  const control=[{id:remote,cents:null,minutes:null},{id:cheap.node_id,cents:5,minutes:10}];
  const pick=(extra={},mode)=>page.rankDevices([fast,cheap],cloud,control,'build','all',
    {values:[100,0,1,1],tags:[],duration:10,...extra},100000,mode);
  assert.equal(pick(),fast);assert.equal(pick({cheapest:true}),cheap);
  assert.equal(pick({budget:4}),undefined);assert.equal(pick({budget:5}),cheap);
  control[1].minutes=9;assert.equal(pick({budget:5}),undefined);
  control[0].cents=0;assert.equal(pick({budget:0}),fast);
  fast.online=false;fast.last_heartbeat_ms=1;cloud[0].status='offline';control[0].mode='standby';
  assert.equal(pick(),undefined);assert.equal(pick({},'standby'),fast);
  control[0].recovering=true;assert.equal(pick({},'standby'),undefined);
});

function composer() {
  const {page,element}=boot(),state=vm.runInContext('state',page),calls=[];
  state.account={cloudLaunch:{}};state.nodes=[];
  for(const [key,value] of Object.entries({'task-title':'demo','task-proj':'build','task-kind':'build_test',
    'task-cmd':'rustc','task-pinned-node':remote,'capacity-scope':'cloud'})) element(key).value=value;
  element('allow-wake').checked=true;element('task-pinned-node').options=[{value:remote}];
  element('task-form').elements=[element('task-title'),element('task-pinned-node')];
  page.setTimeout=resolve=>resolve();
  page.startSubmission=async req=>{calls.push(req);};
  let active=false;
  page.request=async path=>path==='/v1/nodes'?[{...sample(remote,10),online:active,last_heartbeat_ms:Date.now()},
    {...sample(remote+'2',1),last_heartbeat_ms:Date.now()}]:{cloud_nodes:[{node_id:remote,joined:active,status:active?'ready':'offline'},
      {node_id:remote+'2',joined:true,status:'ready'}]};
  page.cloudControl=async({action,node_id})=>{
    if(action==='status') return [{id:remote,mode:active?'active':'standby',session:'a'.repeat(32)}];
    calls.push([action,node_id]);active=true;return {accepted:true};
  };
  return {page,element,state,calls};
}

test('submit wakes the pinned device once, waits for fresh readiness and enforces approval',async()=>{
  const {page,calls}=composer();await page.submitTask();
  assert.equal(calls.length,2);assert.deepEqual(calls[0],['warm',remote]);
  assert.equal(calls[1].pinned_node_id,remote);assert.equal(calls[1].affinity,'pin_local_only');assert.ok(calls[1].requires_approval);
});

test('switching account, editing a draft or replacing the VM stops the in-flight submission',async()=>{
  for(const mode of ['account','draft','replaced']) {
    const {page,element,state,calls}=composer();
    if(mode==='replaced') {
      state.staged={node_id:remote,session:'b'.repeat(32)};
      await assert.rejects(page.submitTask(),/重新分发/);
    } else {
      page.setTimeout=resolve=>{if(mode==='account') state.auth++;else element('task-title').value='other';resolve();};
      await page.submitTask();
    }
    assert.deepEqual(calls,[['warm',remote]]);
  }
});

test('source manifest excludes hidden config and target, sorts deterministically and scopes Cargo cache to dependencies',async()=>{
  const {page}=boot();Object.assign(page,{crypto,btoa,TextEncoder});
  const file=(path,body='entry')=>({webkitRelativePath:'project/'+path,size:Buffer.byteLength(body),arrayBuffer:async()=>new TextEncoder().encode(body).buffer});
  const set=[file('src/main.rs'),file('target/secret.rs'),file('.env'),file('.cargo/config.toml'),file('Cargo.toml'),file('Cargo.lock')];
  const a=await page.sourceManifest(set),b=await page.sourceManifest(set.slice().reverse());
  assert.equal(a.digest,b.digest);assert.deepEqual(Array.from(a.files,f=>f[0]),['Cargo.lock','Cargo.toml','src/main.rs']);
  const [cmd,args]=await page.projectCommand(a);assert.equal(cmd,'cargo');assert.ok(args.includes('--frozen'));
  set[0]=file('src/main.rs','changed');const c=await page.sourceManifest(set);
  assert.notEqual(c.digest,a.digest);assert.equal((await page.projectCommand(c))[1].at(-1),args.at(-1));
  set[5]=file('Cargo.lock','changed');assert.notEqual((await page.projectCommand(await page.sourceManifest(set)))[1].at(-1),args.at(-1));
  await assert.rejects(page.sourceManifest([file('x.rs','\0')]),/UTF-8/);
  await assert.rejects(page.sourceManifest([file('x.rs','a'.repeat(262145))]),/256/);
  const [rustc,params]=await page.projectCommand(await page.sourceManifest([file('main.rs')]));
  assert.equal(rustc,'rustc');assert.equal(params.at(-2),'-o');assert.match(params[0],/^orch-src-[0-9a-f]{64}\/main.rs$/);
});

test('common compute plans preserve project, explicit pin, approval and hard capacity while waiting',async()=>{
  const node=sample(remote,86),local=sample('loom-direct',12);
  const inventory={nodes:[node,local],cloud:[{node_id:remote,status:'busy',joined:true}],control:[{id:remote,cents:7,mode:'active'}]};
  const need={project:'build',tags:['rust'],values:[70,10,1,1],scope:'cloud'};
  const run=opts=>compute.planCompute(inventory,{...need,...opts},{title:'test',command:'python3',args:['main.py']},100000);
  assert.throws(()=>run({}));
  const t=run({wait:true});assert.equal(t.pinned_node_id,remote);assert.ok(t.requires_approval);
  assert.deepEqual(t.required_tags,['rust','orch:capacity:70:10:1:1']);
  assert.equal(run({scope:'all',wait:true}).pinned_node_id,'loom-direct');
  for(const opts of [{pin:'missing'},{budget:6},{project:'private'},{tags:['unknown']},{values:[100,0,1,3]}]) assert.throws(()=>run({...opts,wait:true}));
  inventory.control[0].recovering=true;assert.throws(()=>run({wait:true}));
  inventory.control[0].recovering=false;inventory.cloud[0].joined=false;assert.throws(()=>run({wait:true}));
});

test('wait mode queues pinned standby without waking and keeps approval',async()=>{
  const {page,element,calls}=composer();element('allow-wake').checked=false;element('wait-capacity').checked=true;
  await page.submitTask();assert.equal(calls.length,1);assert.equal(calls[0].pinned_node_id,remote);
  assert.ok(calls[0].requires_approval);assert.deepEqual([...calls[0].required_tags],['orch:capacity:100:0:1:1']);
});

test('chunk sync resumes after interruption, deduplicates and does not submit partial snapshots',async()=>{
  const {page}=boot();Object.assign(page,{crypto,btoa,TextEncoder,setTimeout:resolve=>resolve()});
  const file=(name,body)=>({webkitRelativePath:'root/'+name,size:Buffer.byteLength(body),arrayBuffer:async()=>new TextEncoder().encode(body).buffer});
  const source=await page.sourceManifest([file('a.rs','a'.repeat(131072)+'b'.repeat(131072)),file('b.rs','b'.repeat(131072))],true);
  assert.equal(source.blocks.size,2);assert.equal(source.files[0][1][1],source.files[1][1][0]);
  const saved=new Set();let attempts=0,stages=0;
  page.cloudControl=async({action,blocks,hashes,digest})=>{
    if(action==='project_missing') return {missing:hashes.filter(h=>!saved.has(h))};
    if(action==='project_put') {
      if(++attempts===2) throw Error('interrupted');
      for(const [h,data] of blocks) {assert.equal(h,createHash('sha256').update(Buffer.from(data,'base64')).digest('hex'));saved.add(h);}
      return {ok:true};
    }
    if(action==='stage') stages++;
    return {digest,state:'ready'};
  };
  const upload=()=>page.distributeProject({node_id:remote,session:'a'.repeat(32)},source,()=>true);
  await assert.rejects(upload(),/interrupted/);assert.equal(stages,0);
  assert.equal((await upload()).sent,131072);assert.equal((await upload()).sent,0);assert.equal(attempts,3);
  await assert.rejects(page.sourceManifest([file('a.rs','a'.repeat(8388609))],true),/8 MiB/);
});

test('parallel work refuses bad package names, stale sessions and partial device receipts before submission',async()=>{
  for(const mode of ['partial','changed','ok']) {
    const {page,element,calls}=composer();Object.assign(page,{crypto,btoa,TextEncoder});
    for(const input of ['a','x,x','a,--help','a,b,c,d,e']) assert.throws(()=>page.parallelPackages(input));
    element('parallel-packages').value='a,b';element('project-files').files=['Cargo.toml','Cargo.lock'].map(name=>({
      webkitRelativePath:'root/'+name,size:1,arrayBuffer:async()=>new TextEncoder().encode('x').buffer}));
    element('cloud-project').hidden=false;
    const nodes=[remote,remote+'2'].map(id=>({...sample(id,3),last_heartbeat_ms:Date.now()}));
    let reads=0;
    page.computeInventory=async()=>{reads++;return {nodes,cloud:nodes.map(n=>({node_id:n.node_id,joined:true,status:'ready'})),
      control:nodes.map(n=>({id:n.node_id,session:mode==='changed'?String(reads):'1',sync:2,mode:'active'}))};};
    page.confirmAction=async()=>true;
    page.distributeProject=async target=>mode==='partial' && target.node_id===remote?undefined:{state:'ready'};
    if(mode!=='ok') {await assert.rejects(page.parallelProject());assert.equal(calls.length,0);continue;}
    await page.parallelProject();assert.equal(calls.length,1);
    assert.deepEqual(Array.from(calls[0].steps,s=>s.task.pinned_node_id),[remote,remote+'2']);
    assert.ok(calls[0].steps.every(s=>s.task.requires_approval && !s.after_steps.length));
  }
});

test('foreground inventory never inherits an aborted page refresh',async()=>{
  const {page}=boot({fetch:async(url,init)=>{
    init.signal.throwIfAborted();
    return Response.json(url==='/v1/nodes'?[]:{cloud_nodes:[]});
  }});
  const state=vm.runInContext('state',page);
  state.refreshAbort=new AbortController();state.refreshAbort.abort();state.busy=true;
  assert.equal((await page.computeInventory('cloud')).nodes.length,0);
  state.busy=false;
  await assert.rejects(page.request('/v1/nodes'),{name:'AbortError'});
});

test('parallel lookup rejects mixed or duplicated identities without clearing the pending key',()=>{
  const {page,state}=composer(),pending={key:'a'.repeat(32),kind:'workflow'};
  state.pendingSubmission=pending;
  const tasks=['one','two'].map((task_id,i)=>({task_id,workflow_id:'w',state:'awaiting_approval',req:{
    project_id:'build',requires_approval:true,pinned_node_id:remote+i,depends_on:[],
    payload:{kind:'build_test',command:'cargo',args:['test','--package',task_id]}}}));
  const workflow={workflow_name:'demo',workflow_id:'w',step_task_ids:{pkg1:'one',pkg2:'two'},tasks};
  const finish=()=>page.finishDag({workflow,created:false},state.rev,pending);
  tasks[1].workflow_id='other';assert.throws(finish,/不匹配/);tasks[1].workflow_id='w';
  tasks[1].req.pinned_node_id=remote+'0';assert.throws(finish,/不匹配/);
  assert.equal(state.pendingSubmission,pending);
  tasks[1].req.pinned_node_id=remote+'1';finish();assert.equal(state.pendingSubmission,null);
});

test('Cargo CLI reports expose the reviewed bin, not the package or arbitrary target paths',()=>{
  const {page}=composer();
  const args=['build','--frozen','--manifest-path',`orch-src-${'a'.repeat(64)}/Cargo.toml`,'--target-dir','orch-out-'+'e'.repeat(32),'--bin','my-app','--release','--package','application'];
  assert.equal(page.outputLeaf({command:'cargo',args}),'my-app');
  for(const bad of [args.with(7,'../x'),args.with(5,'target'),args.with(1,'--locked'),[...args,'--config','file']])
    assert.equal(page.outputLeaf({command:'cargo',args:bad}),null);
});

test('background output registration does not open a picker or start a download loop',async()=>{
  const {page,state}=composer(),calls=[];
  state.detail={task_id:'t',state:'awaiting_approval',req:{pinned_node_id:remote,project_id:'build',requires_approval:true,
    payload:{kind:'build_test',command:'rustc',args:['main.rs','-o','demo']}}};
  page.message=()=>{};page.showSaveFilePicker=()=>assert.fail();
  page.cloudControl=async p=>{calls.push(p.action);return {pending:true};};
  await page.registerOutput('other');await page.registerOutput('t');assert.deepEqual(calls,['collect']);
});

test('signed-in user selects destination before completion; corrupt or cross-account data never gets written',async()=>{
  for(const mode of ['ok','corrupt','changed']) {
    const {page}=boot();const state=vm.runInContext('state',page);
    const calls=[];
    const req={pinned_node_id:remote,requires_approval:true,project_id:'build',payload:{kind:'build_test',command:'rustc',args:['build.rs','-o','demo']}};
    state.detail={req,task_id:'t',state:'awaiting_approval'};state.account={cloudLaunch:{}};
    page.atob=atob;page.crypto=crypto;page.refreshAll=()=>{};page.message=()=>{};
    page.setTimeout=resolve=>resolve();
    page.showSaveFilePicker=async()=>({name:'demo',createWritable:async()=>({write:data=>calls.push(Buffer.from(data).toString()),close:()=>calls.push('close')})});
    page.cloudControl=async({action,idx})=>{
      calls.push(action);
      if(action==='collect') return {pending:true};
      if(idx===undefined) return {name:'demo',size:3,parts:1,hash:createHash('sha256').update('abc').digest('hex')};
      if(mode==='changed') state.auth++;
      return {data:mode==='corrupt'?'YWJk':'YWJj'};
    };
    await page.selectOutput('t');
    assert.deepEqual(calls,['collect','read','read',...(mode==='ok'?['abc','close']:[])]);
    req.payload.args[2]='../node.json';assert.equal(page.canReturnOutput(state.detail),false);
  }
});
