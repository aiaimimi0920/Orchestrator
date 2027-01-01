'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs/promises');
const {mkdtemp,writeFile,readFile,rm,mkdir}=fs;
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {sha}=require('./io.cjs');
const {checkpoint}=require('./finish.cjs');
const {vault}=require('./login.cjs');

const nodeId='orch-cloud-codex_cloud-'+'e'.repeat(32)+'-lifecycle-fixture';
const workspace='a'.repeat(64);
const taskId='task_s'+'1'.repeat(32);
const session='f'.repeat(32);
const token='orch_compute_2026123100000.'+'b'.repeat(43)+'.'+'c'.repeat(43);

function stateOf(folder) {
  let db;
  try {
    db=new DatabaseSync(join(folder,'finish.sqlite'),{readOnly:true});
    return db.prepare('SELECT owner,lease,state,reason,attempt,intent FROM finish WHERE id=1').get()??null;
  } catch(e) {
    if(e.code==='ENOENT' || /no such table|unable to open database|database is locked|database is busy/i.test(e.message)) return null;
    throw e;
  } finally {try {db?.close();} catch {}}
}
async function waitFor(read, predicate, timeout=30000) {
  const end=Date.now()+timeout;
  for(;;) {
    const value=await read();
    if(predicate(value)) return value;
    if(Date.now()>=end) throw Error(`fixture timeout: ${JSON.stringify(value)}`);
    await delay(100);
  }
}
function terminate(child) {
  if(child && child.exitCode===null) {
    try {process.kill(child.pid,'SIGKILL');} catch(e) {if(e.code!=='ESRCH') throw e;}
  }
}
function outputJson(child) {
  return new Promise((resolvePromise,reject)=>{
    let out='',err='';
    child.stdout?.on('data',b=>{out+=b;});child.stderr?.on('data',b=>{err+=b;});
    child.once('error',reject);child.once('close',(code,signal)=>resolvePromise({code,signal,out,err}));
  });
}

async function fixture() {
  const root=await mkdtemp(join(tmpdir(),'orch-finish-worker-'));
  const home=join(root,'home');await mkdir(home,{recursive:true});
  const source=join(root,'main.rs'),artifact=join(root,'artifact.o');
  await writeFile(source,'#![no_std]\npub fn probe() {}\n');
  const runtime={networkDown:true,standby:false,taskState:'running',compileCount:0,submitCount:0,
    collectCount:0,approveCount:0,sleepCount:0,requestCount:0};
  const server=http.createServer(async(req,res)=>{
    const rawPath=new URL(req.url,`http://${req.headers.host}`).pathname;
    const path=rawPath==='/auth/compute/session'?rawPath:rawPath.startsWith('/auth/compute/')?rawPath.slice('/auth/compute'.length):rawPath;
    let body='';for await(const chunk of req) body+=chunk;
    const input=body?JSON.parse(body):null;
    if(runtime.networkDown) {req.socket.destroy();return;}
    const reply=value=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    if(req.method==='GET' && path==='/auth/compute/session') {
      reply({workspace,scope:'compute',expires:runtime.expires,lifecycle:nodeId,direct:true});return;
    }
    assert.equal(req.headers.authorization,`Bearer ${token}`);
    if(req.method==='GET' && path==='/v1/nodes') {
      reply([{node_id:nodeId,online:!runtime.standby,last_heartbeat_ms:Date.now(),os:'linux',
        tags:['cpu','rustc','arch:x86_64'],workspaces:[{project_id:'build'}],
        metrics:{active_tasks:0,free_disk_gib:8,free_mem_mib:512}}]);return;
    }
    if(req.method==='GET' && path==='/v1/builds') {
      reply({cloud_nodes:[{node_id:nodeId,joined:!runtime.standby,status:runtime.standby?'offline':'ready'}]});return;
    }
    if(path==='/v1/cloud-control' && input?.action==='status') {
      reply([{id:nodeId,sync:2,mode:runtime.standby?'standby':'active',session:runtime.standby?null:session,
        standbySession:runtime.standby?session:null,seen:Date.now(),outputs:[]}]);return;
    }
    if(path==='/v1/cloud-control' && input?.action==='read') {
      assert.equal(input.task,taskId);assert.equal(input.node_id,nodeId);
      if(input.idx===undefined) {
        const data=await readFile(artifact);
        reply({name:'probe',parts:1,size:data.length,hash:sha(data)});return;
      }
      const data=await readFile(artifact);reply({data:data.toString('base64')});return;
    }
    if(path==='/v1/cloud-control' && input?.action==='sleep') {
      assert.equal(input.node_id,nodeId);assert.equal(input.session,session);
      runtime.sleepCount++;runtime.standby=true;req.socket.destroy();return;
    }
    if(req.method==='GET' && path==='/v1/tasks/'+taskId) {
      runtime.requestCount++;
      if(runtime.taskState==='running') {
        const result=spawnSync(process.env.RUSTC||'rustc',[source,'--crate-type=lib','--emit=obj','-o',artifact],{encoding:'utf8'});
        assert.equal(result.status,0,result.stderr||result.stdout);runtime.compileCount++;runtime.taskState='succeeded';
      }
      reply({task_id:taskId,req:{pinned_node_id:nodeId,requires_approval:true,payload:{kind:'build_test'},project_id:'build'},
        state:runtime.taskState,assigned_node_id:nodeId,exit_code:runtime.taskState==='succeeded'?0:undefined,
        created_at_ms:1,updated_at_ms:runtime.taskState==='succeeded'?4:2});return;
    }
    if(req.method==='GET' && path===`/v1/tasks/${taskId}/events`) {
      reply([{task_id:taskId,seq:1,stream:'system',message:'compiled once on isolated fixture'}]);return;
    }
    if(path==='/v1/task-submissions' && input?.action==='submit') {runtime.submitCount++;reply({created:true,key:input.key});return;}
    if(path==='/v1/cloud-control') {runtime.collectCount++;reply({pending:true});return;}
    assert.fail(`unexpected fixture request ${req.method} ${path}`);
  });
  await new Promise((resolvePromise,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolvePromise);});
  const {port}=server.address();const origin=`http://127.0.0.1:${port}`;runtime.expires=Date.now()+90000;
  const auth={origin,workspace,token,scope:'compute',expires:runtime.expires,lifecycle:nodeId};
  const old={HOME:process.env.HOME,TEMP:process.env.TEMP,TMP:process.env.TMP,LOCALAPPDATA:process.env.LOCALAPPDATA};
  Object.assign(process.env,{HOME:home,TEMP:root,TMP:root,LOCALAPPDATA:home});
  await (await vault()).write(auth);
  const out=join(root,'out'),key='a'.repeat(32),folder=join(out,key);await mkdir(folder,{recursive:true});
  const digest=sha('fixture-source');
  const authHash=sha(JSON.stringify([auth.origin,auth.workspace,auth.lifecycle,auth.expires,auth.token]));
  await checkpoint(folder,{origin,workspace,key,digest,ref:{task:taskId,node_id:nodeId},target:{name:'probe',session},
    background:{authHash,deadline:runtime.expires}});
  return {root,home,origin,folder,server,runtime,old,restore(){for(const [k,v] of Object.entries(old)) v===undefined?delete process.env[k]:process.env[k]=v;}};
}

test('CLI exit is recovered by one lease-fenced worker without duplicate compile or sleep',async t=>{
  const f=await fixture();let cli,contender,ownerPid;
  t.after(async()=>{
    terminate(cli);terminate(contender);const row=stateOf(f.folder);if(row?.owner) {const pid=Number(row.owner.split(':',1)[0]);if(pid && pid!==process.pid) {try {process.kill(pid,'SIGKILL');} catch {}}}
    await new Promise(resolvePromise=>f.server.close(()=>resolvePromise()));await rm(f.root,{recursive:true,force:true});f.restore();
  });
  const cliPath=resolve(__dirname,'orch.cjs');
  cli=spawn(process.execPath,[cliPath,'compute','finish',f.folder],{env:{...process.env},stdio:['ignore','pipe','pipe'],windowsHide:true});
  await waitFor(async()=>stateOf(f.folder),row=>row?.state==='waiting' && row.owner,20000);
  const first=stateOf(f.folder);ownerPid=Number(first.owner.split(':',1)[0]);assert.notEqual(ownerPid,process.pid);
  contender=spawn(process.execPath,[resolve(__dirname,'finish-worker.cjs'),'run',f.folder],{env:{...process.env},stdio:'ignore',windowsHide:true});
  await delay(300);assert.equal(stateOf(f.folder).owner,first.owner);
  terminate(contender);terminate(cli);await delay(100);
  try {process.kill(ownerPid,'SIGKILL');} catch(e) {if(e.code!=='ESRCH') throw e;}
  await waitFor(async()=>stateOf(f.folder),row=>row?.state==='waiting' && row.reason==='network_unavailable',20000);
  f.runtime.networkDown=false;
  const done=await waitFor(async()=>stateOf(f.folder),row=>row?.state==='done',30000);
  assert.equal(done.intent,1);assert.equal(done.attempt?.startsWith('result-'),true);
  assert.equal(f.runtime.compileCount,1);assert.equal(f.runtime.sleepCount,1);assert.equal(f.runtime.submitCount,0);assert.equal(f.runtime.collectCount,0);
  const report=JSON.parse(await readFile(join(f.folder,done.attempt,'report.json'),'utf8'));
  assert.equal(report.ok,true);assert.equal(report.tasks[0].sha256,sha(await readFile(join(f.folder,done.attempt,taskId+'.bin'))));
  const status=spawn(process.execPath,[cliPath,'compute','finish',f.folder,'--status'],{env:{...process.env},stdio:['ignore','pipe','pipe'],windowsHide:true});
  const result=await outputJson(status);assert.equal(result.code,0,result.err);const printed=JSON.parse(result.out);assert.equal(printed.lifecycle.state,'done');assert.equal(printed.tasks[0].sha256,report.tasks[0].sha256);
});