'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtemp,writeFile,readFile,link}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createClient,connect,computeCandidates,planCompute}=require('./sdk.cjs');
const {download,sha,project}=require('./io.cjs');

const id='orch-cloud-codex_cloud-'+'e'.repeat(32)+'-default',workspace='a'.repeat(64);
const node={node_id:id,os:'linux',tags:['rustc','cpu','arch:x86_64'],online:true,workspaces:[{project_id:'build'}],
  metrics:{cpu_usage_pct:10,free_mem_mib:1024,free_disk_gib:8,max_concurrency:2,active_tasks:0}};
const live=()=>({...node,last_heartbeat_ms:Date.now()});
const cloud=[{node_id:id,joined:true,status:'ready'}];
test('cloud inventory separates provider groups, live connections, managed compilers and evaluators',async()=>{
  const session='a'.repeat(32),muse=id.replace('codex_cloud','muse_vm'),agi=id.replace('codex_cloud','antigravity_remote');
  const nodes=[live(),{...live(),node_id:muse,tags:[...node.tags,'loom-eval-v1:1:/usr/bin/node']},
    {...live(),node_id:agi,last_heartbeat_ms:Date.now()-91000}];
  const client=createClient({workspace,origin:'https://fixture.invalid',request:async(path,body)=>{
    if(path==='/v1/nodes') return nodes;
    if(path==='/v1/builds') return {cloud_nodes:nodes.map(n=>({...cloud[0],node_id:n.node_id}))};
    assert.equal(path,'/v1/cloud-control');assert.deepEqual(body,{action:'status'});
    return nodes.map(n=>({id:n.node_id,mode:'active',sync:2,session}));
  }});
  const result=await client.cloudStatus();
  assert.deepEqual(result.map(g=>[g.provider,g.devices[0].joined,g.devices[0].rustProbeReady]),[
    ['codex_cloud',true,true],['antigravity_remote',false,false],['muse_vm',true,false]]);
  assert.equal(result[2].devices[0].role,'evaluator');
  assert.deepEqual(result.map(g=>g.devices[0].rustProbeBlocker),[null,'offline','evaluator']);
  assert.deepEqual(result.map(g=>[g.coldWake.status,g.coldWake.adapter]),[['manual_required',null],['manual_required',null],['manual_required',null]]);
  assert.equal(JSON.stringify(result).includes(session),false);
  nodes.length=0;
  assert.deepEqual((await client.cloudStatus()).map(g=>g.devices.length),[0,0,0]);
});
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'orch-compute-'));
  await writeFile(join(dir,'main.rs'),'fn main(){}');await writeFile(join(dir,'.env'),'never');
  const row={id,session:'f'.repeat(32),sync:2,cents:10,mode:'active'},actions=[];
  const state={dir,out:join(dir,'out'),row,actions};
  const request=async(path,b)=>{
    if(path==='/v1/nodes') return [{...live(),...state.host}];
    if(path==='/v1/builds') return {cloud_nodes:cloud};
    if(b?.action==='status') return [row];
    actions.push(b?.action||path);
    if(b?.action==='project_missing') return {missing:[]};
    if(b?.action==='stage') return {digest:b.digest};
    if(b?.action==='project_status') return {digest:b.digest,state:'cached'};
    if(b?.action==='submit') {
      state.t={task_id:'task_s'+'1'.repeat(32),req:{...b.task,resource_leases:[],depends_on:[],target_kind:'direct_node'},state:'awaiting_approval'};
      state.key=b.key;
      throw Error('lost response');
    }
    if(b?.action==='lookup') return {key:state.key,task:state.t,created:false};
    if(b?.action==='collect') return {pending:true};
    if(path.endsWith('/approve')) return {...state.t,state:'queued'};
    if(path.includes('/events?')) return [];
    if(path.startsWith('/v1/tasks/')) {
      if(state.mutate) return state.mutate(structuredClone(state.t));
      if(actions.some(a=>a.endsWith('/approve'))) return {...state.t,state:'succeeded',assigned_node_id:id,exit_code:0,created_at_ms:1,updated_at_ms:4};
      return state.t;
    }
    if(b?.action==='read' && state.readError) throw state.readError;
    if(b?.action==='read') return b.idx===0?{data:'YWJj'}:{name:'build-'+state.key,parts:1,size:3,hash:sha('abc')};
    throw Error('unexpected '+path);
  };
  state.transport={request,origin:'https://fixture.invalid',workspace};
  state.client=createClient(state.transport);
  return state;
}

test('probe status explains blockers and a fixed build never falls back to a dedicated evaluator',async()=>{
  const f=await fixture();
  const reason=async()=> (await f.client.cloudStatus())[0].devices[0].rustProbeBlocker;
  await assert.rejects(f.client.review(f.dir,{pin:''}),/编号不能为空/);
  f.host={tags:['cpu']};assert.equal(await reason(),'rustc_missing');
  f.host={tags:[...node.tags,'loom-eval-v1:1:/usr/bin/node']};
  assert.equal(await reason(),'evaluator');
  await assert.rejects(f.client.build(f.dir,{pin:id,send:true,out:f.out}),/在线设备不足/);
  f.host={};f.row.sync=1;assert.equal(await reason(),'launcher_session');
  f.row.sync=2;f.row.outputs=Array(8).fill({});assert.equal(await reason(),'output_queue');
  assert.deepEqual(f.actions,[]);
});

test('scope, OS and capability constraints survive dispatch and fail closed',()=>{
  const inv={nodes:[live()],cloud},need={project:'build',os:'linux',tags:['cpu','arch:x86_64','rustc']};
  const task=planCompute(inv,need,{command:'rustc',title:'build'});
  assert.equal(task.required_os,'linux');assert.deepEqual(task.required_tags.slice(0,3),need.tags);
  for(const patch of [{os:'windows'},{tags:['gpu']},{tags:['arch:aarch64']},{tags:['cc']}])
    assert.deepEqual(computeCandidates(inv,{...need,...patch}),[]);
  assert.throws(()=>computeCandidates(inv,{...need,os:'unknown'}));
});
test('no owner secret is sent over non-loopback HTTP or to a noncanonical origin',async()=>{
  for(const origin of ['http://example.invalid','https://example.invalid/path','https://a@example.invalid','https://example.invalid?x=1'])
    await assert.rejects(connect({origin,workspace,session:'a'.repeat(43)}),/会话/);
});
test('review is read-only; any plan drift or expired approval blocks even source upload',async()=>{
  const {dir,row,actions,client,out}=await fixture();
  const {approval,files}=await client.review(dir);
  assert.deepEqual(files,['main.rs']);
  await assert.rejects(client.build(dir,{out}),/核准/);
  await assert.rejects(client.build(dir,{out,approval:approval.replace(/\.\d+\./,'.1.')}),/失效/);
  await assert.rejects(client.build(dir,{out,approval,release:true}),/变化/);
  row.cents++;await assert.rejects(client.build(dir,{out,approval}),/变化/);row.cents--;
  row.session='a'.repeat(32);await assert.rejects(client.build(dir,{out,approval}),/变化/);row.session='f'.repeat(32);
  await writeFile(join(dir,'main.rs'),'fn main(){panic!()}');
  await assert.rejects(client.build(dir,{out,approval}),/变化/);assert.deepEqual(actions,[]);
  await link(join(dir,'main.rs'),join(dir,'copy.rs'));await assert.rejects(project(dir),/链接/);
});
test('lost submit response uses lookup, never approves a changed command',async()=>{
  const f=await fixture(),{approval}=await f.client.review(f.dir);
  f.mutate=t=>{t.req.payload.env={UNREVIEWED:'1'};return t;};
  await assert.rejects(f.client.build(f.dir,{approval,out:f.out}),/核准计划/);
  assert.equal(f.actions.filter(a=>a==='submit').length,1);assert.ok(f.actions.includes('lookup'));
  assert.ok(!f.actions.some(a=>a.endsWith('/approve')));
});
test('checksummed report is exclusive and replay cannot overwrite old files',async()=>{
  const f=await fixture(),{approval}=await f.client.review(f.dir);
  const report=await f.client.build(f.dir,{approval,out:f.out});
  assert.ok(report.ok);assert.equal(report.tasks[0].elapsed_ms,3);
  await assert.rejects(f.client.build(f.dir,{approval,out:f.out}),{code:'EEXIST'});
  assert.equal(await readFile(join(report.folder,report.tasks[0].file),'utf8'),'abc');
  f.row.outputs=[{task:report.tasks[0].id,name:'build-'+report.key}];
  const again=await f.client.fetchResults([report.tasks[0].id],{out:f.out});
  assert.ok(again.ok && report.folder!==again.folder);
  assert.equal(again.tasks[0].sha256,report.tasks[0].sha256);
  assert.equal(f.actions.filter(a=>a==='collect').length,1);
  assert.equal(f.actions.filter(a=>a.endsWith('/approve')).length,1);
  assert.equal(f.actions.filter(a=>a==='submit').length,1);
});
test('failed artifact read preserves confirmed execution without replay or a successful report',async()=>{
  const f=await fixture(),{approval}=await f.client.review(f.dir);
  f.readError=Error('Hub HTTP 422');
  const report=await f.client.build(f.dir,{approval,out:f.out});
  const [t]=report.tasks;
  assert.equal(report.ok,false);assert.equal(t.state,'unconfirmed');
  assert.equal(t.task_state,'succeeded');assert.equal(t.exit_code,0);assert.equal(t.file,undefined);
  assert.equal(t.error,'Hub HTTP 422');
  assert.equal(f.actions.filter(a=>a==='submit').length,1);
  assert.equal(f.actions.filter(a=>a==='collect').length,1);
  assert.equal(f.actions.filter(a=>a.endsWith('/approve')).length,1);
});
test('sleep-after never hides the compile receipt or sleeps before a verified download',async()=>{
  for(const failed of [true,false]) {
    const f=await fixture(),options={pin:id,wake:true,sleepAfter:true};
    f.row.seen=Date.now();
    if(failed) f.readError=Error('return interrupted');
    const client=createClient({...f.transport,lifecycle:id,request:async(path,b)=>{
      if(b?.action==='sleep') {
        f.actions.push('sleep');
        assert.equal(b.session,f.row.session);
        throw Error('Hub HTTP 409');
      }
      return f.transport.request(path,b);
    }});
    const {approval}=await client.review(f.dir,options);
    const report=await client.build(f.dir,{...options,out:f.out,approval});
    assert.equal(report.ok,!failed);
    assert.equal(report.lifecycle.state,failed?'skipped':'unconfirmed');
    assert.equal(f.actions.filter(a=>a==='sleep').length,failed?0:1);
    assert.equal(f.actions.filter(a=>a==='submit').length,1);
    assert.equal(f.actions.includes('warm'),false);
    assert.deepEqual(JSON.parse(await readFile(join(report.folder,'lifecycle.json'),'utf8')),report.lifecycle);
    assert.equal(JSON.parse(await readFile(join(report.folder,'report.json'),'utf8')).ok,!failed);
  }
});
test('lifecycle build retries a transient result read without replaying writes',async()=>{
  const f=await fixture(),options={pin:id,wake:true,sleepAfter:true};
  f.row.seen=Date.now();let meta=0,sleep=0;
  const client=createClient({...f.transport,lifecycle:id,request:async(path,b)=>{
    if(b?.action==='read' && b.idx===undefined && ++meta===1) throw Error('Hub HTTP 503');
    if(b?.action==='sleep') {sleep++;throw Error('lost response');}
    return f.transport.request(path,b);
  }});
  const {approval}=await client.review(f.dir,options);
  const report=await client.build(f.dir,{...options,approval,out:f.out});
  assert.equal(report.ok,true);assert.equal(meta,2);assert.equal(sleep,1);
  assert.equal(report.lifecycle.state,'unconfirmed');
  assert.equal(f.actions.filter(a=>a==='submit').length,1);
  assert.equal(f.actions.filter(a=>a==='collect').length,1);
  assert.equal(f.actions.filter(a=>a.endsWith('/approve')).length,1);
});

test('finish resumes an original result and does not repeat an unconfirmed sleep',async()=>{
  const f=await fixture(),options={pin:id,wake:true,sleepAfter:true};
  const session=f.row.session;
  f.row.seen=Date.now();let sleep=0,meta=0,standby=false;
  const transport={...f.transport,lifecycle:id,request:async(path,b)=>{
    if(b?.action==='read' && b.idx===undefined) meta++;
    if(b?.action==='sleep') {sleep++;throw Error('lost response');}
    if(standby && path==='/v1/builds') return {cloud_nodes:[{node_id:id,joined:false,status:'offline'}]};
    return f.transport.request(path,b);
  }};
  const client=createClient(transport),{approval}=await client.review(f.dir,options);
  f.readError='Hub HTTP 422';
  const first=await client.build(f.dir,{...options,approval,out:f.out});
  assert.equal(first.ok,false);assert.equal(first.lifecycle.state,'skipped');assert.equal(meta,1);assert.equal(sleep,0);
  const checkpoint=await readFile(join(first.folder,'finish.json'),'utf8');
  assert.equal(checkpoint.includes(session),false);
  await assert.rejects(createClient({...transport,workspace:workspace.replace(/^./,c=>c==='0'?'1':'0')}).finish(first.folder),/不属于当前工作区/);
  assert.equal(meta,1);
  f.readError=null;
  f.row.session='e'.repeat(32);
  const rotated=await client.finish(first.folder,{out:f.out});
  assert.equal(rotated.ok,true);assert.equal(rotated.lifecycle.state,'unconfirmed');assert.equal(sleep,0);
  f.row.session=session;
  const pair=await Promise.all([client.finish(first.folder,{out:f.out}),client.finish(first.folder,{out:f.out})]);
  assert.ok(pair.every(r=>r.ok && r.lifecycle.state==='unconfirmed'));
  assert.equal(sleep,1);
  assert.equal(new Set([first.folder,rotated.folder,...pair.map(r=>r.folder)]).size,4);
  standby=true;f.host={online:false};
  Object.assign(f.row,{mode:'standby',session:null,standbySession:session,seen:Date.now()});
  const observed=await client.finish(first.folder,{out:f.out});
  assert.equal(observed.ok,true);assert.equal(observed.lifecycle.state,'standby');assert.equal(observed.lifecycle.changed,false);
  assert.equal(sleep,1);
  assert.equal(JSON.parse(await readFile(join(first.folder,'report.json'),'utf8')).ok,false);
  assert.equal(f.actions.filter(a=>a==='submit').length,1);
  assert.equal(f.actions.filter(a=>a==='collect').length,1);
  assert.equal(f.actions.filter(a=>a.endsWith('/approve')).length,1);
});

test('existing workspaces use the same pinning and manual approval for paired, Loom and SSH nodes',async()=>{
  for(const pin of ['desktop','loom-workstation','ssh-linux']) {
    const calls=[];
    const request=async(path,b)=>{
      if(path==='/v1/nodes') return [{...live(),node_id:pin}];
      if(path==='/v1/builds') return {cloud_nodes:[]};
      if(b?.action==='status') return [];
      calls.push(path);
      return {created:true,key:b.key,task:{task_id:'task_s'+'1'.repeat(32),state:'awaiting_approval',
        req:{...b.task,required_os:null,resource_leases:[],depends_on:[],target_kind:'direct_node'}}};
    };
    const client=createClient({request,origin:'https://fixture.invalid',workspace});
    const {task}=await client.workspaceBuild('build',{pin,release:true});
    assert.equal(task.pinned_node_id,pin);assert.equal(task.requires_approval,true);
    assert.deepEqual(task.payload.args,['build','--frozen','--release']);
    await assert.rejects(client.workspaceBuild('missing',{pin,send:true}));
    assert.deepEqual(calls,[]);
    assert.equal((await client.workspaceBuild('build',{pin,send:true})).state,'awaiting_approval');
    assert.deepEqual(calls,['/v1/task-submissions']);
  }
});

test('stream source descriptors recheck live bytes and reject partial UTF-8',async()=>{
  const {dir}=await fixture(),path=join(dir,'main.rs');
  const data=Buffer.concat([Buffer.alloc(131071,65),Buffer.from('中')]);
  await writeFile(path,data);
  const {source}=await project(dir);
  assert.equal(source.blocks.size,2);
  const first=source.blocks.get(source.files[0][1][0]);
  assert.deepEqual(await first.read(),data.subarray(0,131072));
  await writeFile(path,Buffer.alloc(data.length,66));
  await assert.rejects(first.read(),/文件已变更/);
  await writeFile(path,data.subarray(0,131072));await assert.rejects(project(dir));
});

test('corrupt, truncated, renamed and oversized downloads are rejected',async()=>{
  const meta={name:'probe',hash:sha('abc'),size:3,parts:1};
  for(const change of [{hash:sha('bad')},{name:'../probe'},{size:2},{parts:2},{size:16777217}])
    await assert.rejects(download(async()=>({data:'YWJj'}),{},'probe',{...meta,...change}));
});
