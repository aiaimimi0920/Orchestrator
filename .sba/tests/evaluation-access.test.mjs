import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluationApi,evaluationTargets} from '../../apps/orch-cf-worker/account/evaluation-access.mjs';
import {challenge} from '../../apps/orch-compute/authorize.mjs';
import {frames} from '../../apps/orch-compute/wire.mjs';

const node='orch-loom-test',workspace='build',command='/usr/bin/node';
const {code}=challenge('https://hub.example.org/auth/evaluation',[{node,workspace,nodeBinary:command}]);
const id='task_s'+'1'.repeat(32),key='2'.repeat(32);
const args=['task.mjs',...frames('a'.repeat(64),key,{test:true})[0]];
const request={title:'Orch · isolated evaluation',project_id:workspace,pinned_node_id:node,affinity:'pin_local_only',
  requires_approval:true,max_retries:0,retry_on_disconnect:false,timeout_secs:7200,
  payload:{kind:'build_test',command,args,env:{}}};

test('evaluation grants are restricted to explicit Node paths and dedicated workspaces',()=>{
  assert.deepEqual(evaluationTargets(code),[[node,workspace,command]]);
  for(const invalid of [code.slice(5),code.replace(command,'/tmp/node'),code.replace(command,'/usr/bin/bash'),
    code.replace('build','other'),code.replace(node,'unmanaged'),code+';']) assert.equal(evaluationTargets(invalid),null);
});

test('only the exact adapter and grant-owned receipts may be approved, read or cancelled',async()=>{
  const s={targets:evaluationTargets(code),tasks:[]};
  let created=false,submits=0;
  async function forward(req,path) {
    if(path==='/v1/nodes') return Response.json([{node_id:node,online:true,tags:['loom-managed-v1'],
      last_heartbeat_ms:Date.now(),workspaces:[{project_id:workspace,path:'private'}]}]);
    if(path==='/v1/task-submissions') {
      submits++;
      assert.deepEqual((await req.json()).task,request);
      return Response.json({created,task:{task_id:id}});
    }
    return Response.json({ok:true});
  }
  const call=async(path,body,search='')=>evaluationApi(new Request('https://hub.example.org'+path+search,
    body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}),path,search,s,forward,ids=>s.tasks.push(...ids));
  const submit=async task=>(await call('/v1/task-submissions',{action:'submit',key,task})).status;
  for(const patch of [{project_id:'Judge'},{pinned_node_id:'orch-loom-other'},{requires_approval:false},
    {resource_leases:[]},...[{args:['other.mjs',...args.slice(1)]},{command:'/usr/local/bin/node'},
      {args:['task.mjs','--eval','X']},{env:{NODE_OPTIONS:'x'}}].map(p=>({payload:{...request.payload,...p}}))])
    assert.equal(await submit({...request,...patch}),403);
  assert.equal(submits,0);
  assert.equal(await submit(request),403);
  const path='/v1/tasks/'+id;
  for(const [p,v] of [[path],[path+'/approve',{approved:true}],[path+'/cancel',{}]]) assert.equal((await call(p,v)).status,403);
  created=true;
  assert.equal(await submit(request),200);
  assert.equal((await call(path+'/events',null,'?after_seq=10&limit=64')).status,200);
  assert.equal((await call(path+'/events',null,'?after_seq=10&limit=256')).status,403);
  assert.equal((await call(path+'/approve',{approved:true})).status,200);
  assert.equal((await call(path+'/cancel',{})).status,200);
  assert.doesNotMatch(await (await call('/v1/nodes')).text(),/private/);
  s.tasks=Array(64).fill(id);
  assert.equal(await submit(request),429);
});
