// Real managed node, private host, Windows job, pipe and Worker. The App and
// model are always synthetic; only --isolated-core opts in to a real test Core.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolatedExecutable,liveIdentity,observeExit,withCore} from './loom-isolated-core.mjs';

const hc=isolatedExecutable();

export async function exerciseHerdr({cli,api,waitCompute,until,home,node_id,rustc,orchRoot,host}) {
  const root=join(home,'synthetic-herdr'), projects=join(home,node_id,'projects'), cwd=join(projects,'build');
  const exe=join(root,'synthetic.exe'), profile=join(root,'private-home'), config=join(root,'herdr.toml');
  mkdirSync(profile,{recursive:true});
  // FIXTURE_MANAGED_HOST compiles a synthetic launcher into the shim. In real
  // Core mode only hc may launch the host; don't inherit this or any HC_* key.
  const compiler=hc===null?{...process.env,FIXTURE_MANAGED_HOST:host}:
    Object.fromEntries(Object.entries(process.env).filter(([key])=>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|LIB|LIBPATH|INCLUDE)$/i.test(key)));
  execFileSync(rustc,[join(orchRoot,'apps/orch-node/tests/herdr/fixture.rs'),'-o',exe],{
    cwd:root,windowsHide:true,env:{...compiler,FIXTURE_NODE:process.execPath,
      FIXTURE_SCRIPT:fileURLToPath(new URL('./loom-synthetic-adapter.mjs',import.meta.url))}});
  writeFileSync(config,`hc = '${exe}'\napp = '${exe}'\ncodex = '${exe}'\ncodex_home = '${profile}'\nwritable_projects = ["build"]\n[spaces]\nbuild = 'spdemo'\n`);
  await withCore(hc,root,host,cwd,async core=>{
    writeFileSync(join(root,'cwd.json'),JSON.stringify({cwd,core}),{flag:'wx'});
    try {
      const invalid=join(root,'invalid.toml');
      writeFileSync(invalid,'[spaces]\n',{flag:'wx'});
      await cli('enable',projects,'--herdr-config',invalid);
      await waitCompute('failed','orch_herdr_not_ready');
      await runTurns({cli,api,waitCompute,until,projects,cwd,config,core,exe});
    } catch(error) {
      const failure=join(root,'control-failure.json');
      if(core && existsSync(failure)) console.error('Isolated control failure:',readFileSync(failure,'utf8'));
      throw error;
    } finally {
      await cli('disable');await waitCompute('disabled');
    }
  });
  if(hc===null) console.log('PASS managed Herdr synthetic adapter: approved write policy, same host two turns, host_exited');
  else console.log('PASS managed Herdr isolated Core: synthetic App/model, same live terminal and PID for two turns, host_exited, original process exited, Core stopped');
}

async function runTurns({cli,api,waitCompute,until,projects,cwd,config,core,exe}) {
  await cli('enable',projects,'--herdr-config',config);
  const active=await waitCompute('connected');
  assert.equal(active.herdr,true);
  const node_id=active.nodeId;
  assert.equal(node_id,(await api('builds')).loom_targets.find(t=>t.host_id==='device-000-local').node_id);
  await until('write capability',async()=> (await api('nodes')).some(n=>n.node_id===node_id && n.online &&
    n.tags.includes('herdr:write:v1:agent:codex:build') && n.metrics.max_concurrency===1));
  const task=await api('tasks',{title:'synthetic implementation',project_id:'build',pinned_node_id:node_id,
    payload:{kind:'agent_dispatch',agent:'codex',role_template:'implementer',session_mode:'herdr_interactive',prompt:'fixture one'}});
  assert.equal(task.state,'awaiting_approval');
  const path='tasks/'+task.task_id;
  await api(path+'/approve',{approved:true});
  const done=async n=>{
    let t;
    await until('synthetic turn '+n,async()=>{
      t=await api(path);
      assert.notEqual(t.state,'failed',t.summary);
      return t.state==='succeeded' && t.session.turn_count===n;
    },60000);
    assert.equal(readFileSync(join(cwd,'synthetic-result.txt'),'utf8'),String(n+1));
    return t;
  };
  function act(t,action) {
    const {task_id,created_at_ms,state,assigned_node_id,retry_count,session:{turn_count,session_id}}=t;
    return api(path+'/turn-action',{expected:{task_id,created_at_ms,state,assigned_node_id,
      attempt:{retry_count,turn_count},session_id,pending_question:null},action});
  }
  const first=await done(0);
  const original=core && liveIdentity(core);
  await act(first,{kind:'reply',message:'fixture two'});
  const second=await done(1);
  assert.equal(first.session.session_id,second.session.session_id);
  if(core) assert.deepEqual(liveIdentity(core),original);
  const confirmExit=core && await observeExit(core,exe,original.pid);
  await act(second,{kind:'release'});
  await until('original host exit',async()=> (await api(path)).session.resident_release==='host_exited');
  if(core) await confirmExit(until);
}
