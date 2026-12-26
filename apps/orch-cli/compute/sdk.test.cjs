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
async function fixture() {
  const dir=await mkdtemp(join(tmpdir(),'orch-compute-'));
  await writeFile(join(dir,'main.rs'),'fn main(){}');await writeFile(join(dir,'.env'),'never');
  const row={id,session:'f'.repeat(32),sync:2,cents:10,mode:'active'},actions=[];
  const state={dir,out:join(dir,'out'),row,actions};
  const request=async(path,b)=>{
    if(path==='/v1/nodes') return [live()];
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
    if(b?.action==='read') return b.idx===0?{data:'YWJj'}:{name:'build-'+state.key,parts:1,size:3,hash:sha('abc')};
    throw Error('unexpected '+path);
  };
  state.client=createClient({request,origin:'https://fixture.invalid',workspace});
  return state;
}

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
