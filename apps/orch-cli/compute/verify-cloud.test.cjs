'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtemp,writeFile,readFile}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {sha}=require('./io.cjs');
const {verifyCloud,heartbeat,artifact}=require('./verify-cloud.cjs');

const pin=`orch-cloud-antigravity_remote-${'a'.repeat(32)}-fixture`;
const id='task_s'+'b'.repeat(32);
const live=()=>({node_id:pin,online:true,last_heartbeat_ms:Date.now(),os:'linux',tags:['cpu','rust','arch:x86_64'],
  workspaces:[{project_id:'build'}],metrics:{cpu_usage_pct:0,free_mem_mib:512,free_disk_gib:8,max_concurrency:2,active_tasks:0}});

test('Cargo verification plan is pinned, read-only, and does not disclose the launcher session',async()=>{
  const session='e'.repeat(32),calls=[];
  const transport={origin:'https://fixture.invalid',workspace:'c'.repeat(64),request:async(path,body)=>{
    calls.push(path);
    if(path==='/v1/nodes') return [live()];
    if(path==='/v1/builds') return {cloud_nodes:[{node_id:pin,status:'ready',joined:true}]};
    assert.equal(path,'/v1/cloud-control');assert.deepEqual(body,{action:'status'});
    return [{id:pin,mode:'active',session,sync:2,extended:true}];
  }};
  for(const bad of ['',undefined,'desktop',pin.replace('fixture','outside-of-project')])
    await assert.rejects(verifyCloud(transport,{pin:bad}),/完整的云设备编号/);
  assert.equal(calls.length,0);
  const plan=await verifyCloud(transport,{pin});
  assert.equal(plan.task.pinned_node_id,pin);
  assert.deepEqual(plan.files,['Cargo.lock','Cargo.toml','src/main.rs','src/probe.rs']);
  assert.equal(plan.task.payload.command,'cargo');
  assert.deepEqual(plan.task.payload.args.slice(0,4),['build','--frozen','--manifest-path',`orch-src-${plan.digest}/Cargo.toml`]);
  assert.equal(plan.task.retry_on_disconnect,false);
  assert.equal(JSON.stringify(plan).includes(session),false);
  await assert.rejects(verifyCloud(transport,{pin:pin+'-other'}),/在线设备不足/);
});

test('a stale, ambiguous or disconnected node is not recovery evidence',async()=>{
  for(const rows of [[],[live(),live()],[{...live(),metrics:{max_concurrency:0}}],[{...live(),online:false}],[{...live(),last_heartbeat_ms:Date.now()-95000}]])
    await assert.rejects(heartbeat({request:async()=>rows},pin),/未连接或心跳已过期/);
});

test('a heartbeat under a different managed session does not count toward a warm cycle',async()=>{
  const {transport,options}=museFixture();
  await assert.rejects(heartbeat(transport,options.pin,'d'.repeat(32)),/心跳期间原启动器已变化/);
});

function museFixture() {
  const muse=`orch-cloud-muse_vm-${'a'.repeat(32)}-secure-vm`;
  const device={...live(),node_id:muse,tags:['cpu','rustc','arch:x86_64']};
  const row={id:muse,mode:'active',sync:2,session:'e'.repeat(32),outputs:[]};
  const data=Buffer.alloc(128);
  data.write('7f454c46020101','hex');data.writeUInt16LE(3,16);data.writeUInt16LE(62,18);
  data.write('orch-cloud-probe:42',64);
  const events=[{task_id:id,seq:42,stream:'system',message:`Started on node '${muse}'`}];
  let task,submits=0,approvals=0,downloads=0,uploads=0,logs=0;
  const transport={origin:'https://fixture.invalid',workspace:'c'.repeat(64),request:async(path,b)=>{
    if(path==='/v1/nodes') return [{...device,last_heartbeat_ms:Date.now()}];
    if(path==='/v1/builds') return {cloud_nodes:[{node_id:muse,status:'ready',joined:true}]};
    if(b?.action==='status') return [row];
    if(b?.action==='project_missing') return {missing:b.hashes};
    if(b?.action==='project_put') {uploads++;assert.equal(b.blocks.length,1);return {ok:true};}
    if(b?.action==='stage') {assert.deepEqual(b.files.map(([name])=>name),['main.rs']);return {digest:b.digest};}
    if(b?.action==='project_status') return {digest:b.digest,state:'ready'};
    if(b?.action==='submit') {
      submits++;
      task={task_id:id,req:{...b.task,resource_leases:[],depends_on:[],target_kind:'direct_node'},state:'awaiting_approval'};
      return {key:b.key,created:true,task};
    }
    if(b?.action==='collect') {
      row.outputs.push({task:id,name:task.req.payload.args.at(-1)});
      return {pending:true};
    }
    if(path===`/v1/tasks/${id}/approve`) {
      approvals++;
      return task={...task,state:'succeeded',assigned_node_id:muse,exit_code:0,created_at_ms:1,updated_at_ms:4};
    }
    if(path===`/v1/tasks/${id}`) return task;
    if(b?.action==='read') {
      assert.equal(b.task,id);assert.equal(b.node_id,muse);
      if(b.idx===undefined) return {name:row.outputs[0].name,hash:sha(data),size:data.length,parts:1};
      downloads++;return {data:data.toString('base64')};
    }
    if(path.startsWith(`/v1/tasks/${id}/events?`)) {logs++;return events;}
    assert.fail(path);
  }};
  const options={pin:muse,rustc:true};
  return {transport,options,row,events,data,counts:()=>[uploads,submits,approvals,downloads,logs]};
}

test('Muse single-file plan binds one submission, two downloads and a single node start',async()=>{
  const {transport,options,row,events,data,counts}=museFixture(),muse=options.pin;
  const plan=await verifyCloud(transport,options);
  assert.deepEqual(counts(),[0,0,0,0,0]);
  assert.deepEqual(plan.files,['main.rs']);assert.equal(plan.task.payload.command,'rustc');
  assert.equal(plan.task.pinned_node_id,muse);assert.equal(plan.task.retry_on_disconnect,false);
  assert.equal(JSON.stringify(plan).includes(row.session),false);
  const out=await mkdtemp(join(tmpdir(),'orch-verify-'));
  const run={...options,out,approval:plan.approval};
  row.mode='offline';
  const abort=new AbortController();
  await assert.rejects(verifyCloud({...transport,signal:abort.signal},{...run,progress:()=>abort.abort()}),{name:'AbortError'});
  assert.deepEqual(counts(),[0,0,0,0,0]);
  const waits=[];
  const proof=await verifyCloud(transport,{...run,progress:event=>{
    if(event.waitingFor) {waits.push(event);row.mode='active';}
  }});
  assert.deepEqual(waits,[{waitingFor:'capacity_or_policy',node_id:muse}]);
  assert.deepEqual(counts(),[1,1,1,2,2]);
  assert.equal(proof.output,plan.task.payload.args.at(-1));assert.equal(proof.startedSeq,42);
  assert.equal(proof.eventsSha256,sha(JSON.stringify(events)));assert.equal(proof.sha256,sha(data));
  assert.deepEqual(JSON.parse(await readFile(join(proof.folder,'verified.json'),'utf8')),proof);
});

test('an ambiguous sleep, rotated launcher during refetch or duplicate start cannot certify a cycle',async()=>{
  await Promise.all(['lost','rotated','duplicate'].map(async failure=>{
    const {transport,options,row,counts}=museFixture(),{pin}=options,session=row.session;
    const actions=[];
    const standby=()=>Object.assign(row,{mode:'standby',session:null,standbySession:session,seen:Date.now()});
    standby();
    const scoped={...transport,lifecycle:pin,async request(path,b){
      if(b?.action==='warm' || b?.action==='sleep') {
        actions.push(b.action);
        assert.equal(b.session,session);
        if(b.action==='warm') Object.assign(row,{mode:'active',session,standbySession:null});
        else {standby();if(failure==='lost') throw Error('response lost');}
        return {accepted:true};
      }
      const value=await transport.request(path,b);
      if(row.mode==='standby') {
        if(path==='/v1/nodes') return [{...value[0],online:false,last_heartbeat_ms:Date.now()-60000}];
        if(path==='/v1/builds') return {cloud_nodes:[{node_id:pin,joined:false,status:'offline'}]};
        if(failure==='rotated' && b?.action==='read' && b.idx===0) row.standbySession='d'.repeat(32);
      }
      if(failure==='duplicate' && path.includes('/events?')) return [...value,{...value[0],seq:43}];
      return value;
    }};
    const args={...options,lifecycle:true},plan=await verifyCloud(scoped,args);
    const out=await mkdtemp(join(tmpdir(),'orch-cycle-'));
    await assert.rejects(verifyCloud(scoped,{...args,out,approval:plan.approval}),
      failure==='lost'?/休眠未确认.*不要重新提交/:failure==='rotated'?/未确认原启动器待命/:/唯一一次启动/);
    assert.deepEqual(actions,['warm','sleep']);
    const downloads=failure==='lost'?1:2;
    assert.deepEqual(counts(),[1,1,1,downloads,downloads]);
    const folder=join(out,plan.approval.split('.')[0]);
    assert.equal(JSON.parse(await readFile(join(folder,'report.json'))).ok,true);
    await assert.rejects(readFile(join(folder,'verified.json')),{code:'ENOENT'});
  }));
});

test('a confirmed compile with a refused return directs the operator to the original task',async()=>{
  const task={id,node_id:pin,state:'unconfirmed',task_state:'succeeded',exit_code:0,error:'Hub HTTP 422'};
  await assert.rejects(artifact({ok:false,tasks:[task]},pin,id),/编译已成功.*Hub HTTP 422.*task_s.*不要重新提交/);
});

test('a matching SHA alone is not a successful Cargo acceptance receipt',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'orch-verify-'));
  const data=Buffer.alloc(128);
  data.write('7f454c46020101','hex');data.writeUInt16LE(3,16);data.writeUInt16LE(62,18);
  data.write('orch-cloud-cargo:333338333350000',64);
  const t={id,node_id:pin,file:id+'.bin',name:'orch-cloud-probe',state:'succeeded',exit_code:0,bytes:data.length,sha256:sha(data)};
  const report={ok:true,tasks:[t],folder};
  await writeFile(join(folder,t.file),data,{flag:'wx'});
  assert.deepEqual(await artifact(report,pin,id),data);
  for(const diff of [{node_id:pin+'-other'},{id:'wrong'},{exit_code:1},{bytes:1},{sha256:'0'.repeat(64)}])
    await assert.rejects(artifact({...report,tasks:[{...t,...diff}]},pin,id));
  for(const offset of [0,4,5,16,18,70]) {
    const invalid=Buffer.from(data);invalid[offset]=0;
    await writeFile(join(folder,t.file),invalid);
    await assert.rejects(artifact({...report,tasks:[{...t,sha256:sha(invalid)}]},pin,id),/ELF/);
  }
});
