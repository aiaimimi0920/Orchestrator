// Task assertions for the real Hub and managed Otter nodes. Nothing here
// resolves an installed agent, account, Core, or checkout from the environment.
import assert from 'node:assert/strict';
import {liveIdentity,observeExit} from './loom-isolated-core.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export {dispatchProof} from './loom-smoke-otter-proof.mjs';

export function buildFixture({api,until,rustc}) {
  let n=0;
  async function pending(device) {
    const root=join(device.projects,'build'),name=`artifact${++n}`;
    const source=name+'.rs',output=name+'.obj',file=join(root,output);
    // An exported, non-zero COFF data section forces multiple return frames.
    writeFileSync(join(root,source),`#[no_mangle] pub static DATA:[u8;500000]=[${n};500000];\n`,{flag:'wx'});
    const task=await api('tasks',{title:'Otter rustc '+n,project_id:'build',pinned_node_id:device.node,
      required_tags:['loom-output-v1'],requires_approval:true,
      payload:{kind:'build_test',command:rustc,args:['--crate-type=lib','--emit=obj',source,'-o',output],env:{}}});
    assert.equal(task.state,'awaiting_approval');
    assert.ok(!existsSync(file),'compiler ran before approval');
    return {task,path:'tasks/'+task.task_id,file,output};
  }
  async function run(device) {
    const {task,path,file,output}=await pending(device);
    const approved=await api(path+'/approve',{approved:true});
    assert.equal(approved.assigned_node_id,device.node);
    await until('pinned rustc build',async()=>{
      const current=await api(path);
      assert.notEqual(current.state,'failed','approved Otter build failed');
      return current.state==='succeeded' && current.assigned_node_id===device.node;
    },60000);
    const bytes=readFileSync(file);
    assert.equal(bytes.readUInt16LE(0),0x8664);
    const read={action:'read',node_id:device.node,task:task.task_id};
    const meta=await api('loom-outputs',read);
    assert.equal(meta.name,output);assert.equal(meta.size,bytes.length);
    assert.equal(meta.hash,createHash('sha256').update(bytes).digest('hex'));
    assert.ok(meta.parts>1 && meta.parts===Math.ceil(meta.size/(384*1024)));
    const parts=[];
    for(let idx=0;idx<meta.parts;idx++) {
      const {data}=await api('loom-outputs',{...read,idx});
      parts.push(Buffer.from(data,'base64'));
    }
    assert.ok(Buffer.concat(parts).equals(bytes),'returned artifact bytes do not match compiler output');
    return meta.hash;
  }
  async function approveStale({task,path},oldNode) {
    const before=await api(path);
    assert.equal(before.state,'awaiting_approval');
    assert.ok(before.req.pinned_node_id===oldNode,'pending task changed its pin');
    const receipt=await api(path+'/approve',{approved:true});
    for(const record of [receipt,await api(path)]) {
      assert.ok(record.task_id===task.task_id && record.req.pinned_node_id===oldNode);
      assert.equal(record.state,'failed');
      assert.ok(!record.assigned_node_id,'revoked task was assigned');
    }
  }
  return {pending,run,approveStale};
}

// With an isolated Core only hc may launch the host. App and model stay
// synthetic in either case; never discover or inherit a user's Core session.
export function syntheticConfig(device,{rustc,orchRoot,host,core}) {
  const root=join(device.dir,'synthetic-herdr'),cwd=join(device.projects,'build');
  const exe=join(root,'synthetic.exe'),config=join(root,'herdr.toml'),profile=join(root,'private-home');
  mkdirSync(profile,{recursive:true});
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|LIB|LIBPATH|INCLUDE)$/i.test(key)));
  execFileSync(rustc,[join(orchRoot,'apps/orch-node/tests/herdr/fixture.rs'),'-o',exe],{
    cwd:root,windowsHide:true,timeout:30000,env:{...env,FIXTURE_NODE:process.execPath,
      ...(core?{}:{FIXTURE_MANAGED_HOST:host}),
      FIXTURE_SCRIPT:fileURLToPath(new URL('./loom-synthetic-adapter.mjs',import.meta.url))}});
  writeFileSync(join(root,'cwd.json'),JSON.stringify({cwd,core}),{flag:'wx'});
  writeFileSync(config,`hc = '${exe}'\napp = '${exe}'\ncodex = '${exe}'\ncodex_home = '${profile}'\nwritable_projects = ["build"]\n[spaces]\nbuild = 'spdemo'\n`,{flag:'wx'});
  return config;
}

export async function syntheticTurns(device,{api,until,whileResident,core}) {
  const task=await api('tasks',{title:'Otter synthetic implementation',project_id:'build',pinned_node_id:device.node,
    payload:{kind:'agent_dispatch',agent:'codex',role_template:'implementer',session_mode:'herdr_interactive',prompt:'fixture one'}});
  assert.equal(task.state,'awaiting_approval');
  const path='tasks/'+task.task_id;
  assert.equal((await api(path+'/approve',{approved:true})).assigned_node_id,device.node);
  async function turn(n) {
    let current;
    await until('synthetic Otter turn '+n,async()=>{
      current=await api(path);
      assert.notEqual(current.state,'failed','synthetic Otter turn failed');
      return current.state==='succeeded' && current.session.turn_count===n;
    },60000);
    assert.equal(readFileSync(join(device.projects,'build','synthetic-result.txt'),'utf8'),String(n+1));
    return current;
  }
  function act(t,action) {
    const {task_id,created_at_ms,state,assigned_node_id,retry_count,session:{turn_count,session_id}}=t;
    return api(path+'/turn-action',{expected:{task_id,created_at_ms,state,assigned_node_id,
      attempt:{retry_count,turn_count},session_id,pending_question:null},action});
  }
  const first=await turn(0);
  const original=core && liveIdentity(core);
  // Hold a real resident owner across the update. The reply must still reach
  // the very same synthetic process, not a replacement session.
  await whileResident();
  await act(first,{kind:'reply',message:'fixture two'});
  const second=await turn(1);
  assert.ok(first.session.session_id && second.session.session_id===first.session.session_id);
  if(core) assert.deepEqual(liveIdentity(core),original);
  const confirmExit=core && await observeExit(core,join(device.dir,'synthetic-herdr','synthetic.exe'),original.pid);
  await act(second,{kind:'release'});
  await until('synthetic Otter release',async()=> (await api(path)).session.resident_release==='host_exited');
  if(core) {
    await confirmExit(until);
    console.log('PASS Otter isolated Core: same terminal and PID across upgrade request, original host exited');
  }
}
