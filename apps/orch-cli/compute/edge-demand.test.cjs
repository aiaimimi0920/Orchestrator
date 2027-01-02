'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {submit}=require('./edge-demand.cjs');

const node_id='orch-cloud-codex_cloud-'+'a'.repeat(32)+'-asenvcfg_base';
const task_id='task_s'+'1'.repeat(32);
function fixture(created_at_ms,replyOffset=0) {
  const writes=[];
  const transport={origin:'https://hub.example',workspace:'b'.repeat(64),async request(path,v) {
    if(path==='/v1/nodes') return [{node_id,os:'linux',online:false,last_heartbeat_ms:1,
      tags:['rustc','cpu','arch:x86_64'],workspaces:[{project_id:'build'}]}];
    if(path==='/v1/builds') return {cloud_nodes:[]};
    if(path==='/v1/cloud-control' && v.action==='status') return [{id:node_id,mode:'offline',resident:'f'.repeat(64)}];
    writes.push(v);
    if(path==='/v1/task-submissions') return {created:true,key:v.key,task:{task_id,created_at_ms,
      state:'awaiting_approval',req:{...v.task,target_kind:'direct_node',depends_on:[],resource_leases:[]}}};
    assert.equal(v.action,'schedule');
    return {task:task_id,node_id,digest:v.digest,deadline:v.deadline+replyOffset,state:'waiting'};
  }};
  return {writes,transport};
}

test('clock skew: cap at Hub creation + 4 minutes without extending approval',async()=>{
  for(const delta of [-30000,30000]) {
    const created=Date.now()+delta,{writes,transport}=fixture(created);
    const plan=await submit(transport,node_id);
    assert.equal(writes.length,0);
    const result=await submit(transport,node_id,undefined,plan.approval);
    assert.deepEqual(writes.map(x=>x.action),['submit','schedule']);
    assert.equal(result.deadline,Math.min(plan.deadline,created+240000));
    assert.equal(writes[1].task,task_id);
  }
});

test('invalid creation clock or changed deadline receipt fails closed; no replay',async()=>{
  for(const created of [undefined,0,Date.now()+300000,Date.now()]) {
    const {writes,transport}=fixture(created,1);
    const p=await submit(transport,node_id);
    await assert.rejects(submit(transport,node_id,undefined,p.approval),new RegExp(task_id));
    assert.equal(writes.length,created>0 && created<p.deadline?2:1);
  }
});
