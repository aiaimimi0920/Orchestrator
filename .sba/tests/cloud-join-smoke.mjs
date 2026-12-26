// Local Worker + two synthetic NAccount workspaces + real outbound orch-node.
// Run after building the Worker and cargo build --locked -p orch-node.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {localFixture,LocalUser,root} from './account-fixture.mjs';

const binary=join(root,'target','debug',process.platform==='win32'?'orch-node.exe':'orch-node');
assert.ok(existsSync(binary),'build orch-node first');
const fixture=await localFixture(4897,{releaseId:'d'.repeat(64)});
const {origin,dir}=fixture;
const a=new LocalUser(origin),b=new LocalUser(origin),anon=new LocalUser(origin);
async function api(user,path,body,status=200){
  const response=await user.call(path,body?{method:'POST',body}:{});
  assert.equal(response.status,status,path+' returned '+response.status);
  if(status<400) return response.json();
}
async function until(label,probe){
  const end=Date.now()+20000;
  do {if(await probe()) return; await delay(150);} while(Date.now()<end);
  throw Error('Timed out waiting for '+label);
}
const inventory=()=>api(a,'/v1/builds');
async function exercise(p,A,B){
  const {key,provider}=p,environment=provider==='antigravity_remote'?'fixture-project':p.environment;
  const issue={action:'pair_cloud',provider,key,environment};
  if(provider==='antigravity_remote') await api(a,'/v1/builds',{...issue,environment:p.environment},400);
  const {node_id,pairing_code}=await api(a,'/v1/builds',issue);
  const find=async()=>(await inventory()).cloud_nodes.find(n=>n.node_id===node_id);
  assert.equal(await find(),undefined);
  const profile={node_id,display_name:'test',os:'linux',tags:[],agents:[],apps:[],lan:{lan_segment_id:'',local_ips:[]},
    workspaces:[{project_id:'build',is_primary_worktree:true,root_path:'/demo'}],online:true,last_heartbeat_ms:0,
    metrics:{cpu_usage_pct:0,free_mem_mib:1000,free_disk_gib:15,max_concurrency:2,active_tasks:0}};
  const reject=(prefix,overrides={})=>api(anon,prefix+'/v1/pairing/complete',{pairing_code,profile:{...profile,...overrides}},400);
  await reject(B); await reject(A,{node_id:node_id+'x'}); await reject(A,{node_id:'ordinary'}); await reject(A,{workspaces:[]});
  const base=join(dir,provider),projects=join(base,'projects'),work=join(projects,'build'),scratch=join(base,'scratch');
  mkdirSync(work,{recursive:true}); mkdirSync(scratch);
  writeFileSync(join(work,'probe.rs'),'fn main() { println!("orch"); }');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^ORCH_/i.test(k)));
  const child=spawn(binary,['--hub',origin+A,'--node-id',node_id,'--projects-root',projects,'--scratch-dir',scratch,
    '--state-file',join(base,'node.json'),'--pair-code','-'],{windowsHide:true,env,cwd:base,stdio:['pipe','ignore','ignore']});
  const exit=once(child,'exit');
  try {
    child.stdin.end(pairing_code+'\n');
    await until('authenticated heartbeat',async()=>{
      assert.equal(child.exitCode,null,'orch-node exited before joining');
      return (await find())?.status==='ready';
    });
    assert.equal((await find()).joined,true);
    await reject(A);
    assert.deepEqual((await api(b,'/v1/builds')).cloud_nodes,[]);
    const task={title:'isolated rustc',project_id:'build',pinned_node_id:node_id,requires_approval:false,
      payload:{kind:'build_test',command:'rustc',args:['probe.rs','--emit=metadata','-o','probe.rmeta'],env:{}}};
    const submitted=await api(a,'/v1/tasks',task,201);
    assert.equal(submitted.state,'awaiting_approval');
    const path='/v1/tasks/'+submitted.task_id;
    const approved=await api(a,path+'/approve',{approved:true});
    assert.equal(approved.assigned_node_id,node_id);
    await until('rustc completion',async()=>{
      const record=await api(a,path);
      assert.notEqual(record.state,'failed','isolated rustc failed');
      return record.state==='succeeded';
    });
    assert.ok(existsSync(join(work,'probe.rmeta')));
  } finally {
    if(child.exitCode===null) child.kill();
    await exit;
  }
  await until('socket disconnect',async()=>(await find())?.status==='offline');
  assert.equal((await find()).joined,false);
  console.log('PASS:',provider,'workspace binding, heartbeat, approval, rustc, disconnect');
}
try {
  const A='/w/'+(await a.login('A')).workspace,B='/w/'+(await b.login('B')).workspace;
  const {cloud_imports}=await inventory();
  assert.equal(cloud_imports.length,3);
  for(const p of cloud_imports) await exercise(p,A,B);
} finally {await fixture.close();}
