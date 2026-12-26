import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {boot} from './page.mjs';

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
