// Local-only integration across the production entrypoint, SQLite DOs and R2.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {localFixture,LocalUser,root} from './account-fixture.mjs';
import {toolEnvironment} from '../worker-package.mjs';
import {createProductionOps} from '../deployer.mjs';
import {checkDevices} from './account-devices.mjs';
import {checkR2Leases} from './r2-lease.mjs';
import {checkLoomEnrollment} from './loom-enrollment-worker.mjs';

const releaseId='d'.repeat(64); // synthetic, never the identity of an existing publication
const fixture=await localFixture(4896,{releaseId,dryRun:(file,dir)=>execFileSync(process.execPath,
  [join(root,'.sba/node_modules/wrangler/bin/wrangler.js'),'deploy','--dry-run','--config',file,'--outdir',join(dir,'bundle')],
  {cwd:root,env:toolEnvironment(process.env),stdio:'inherit',timeout:120000})});
const {origin}=fixture;
async function ok(res,status=200){
  assert.equal(res.status,status,`unexpected HTTP ${res.status} on ${new URL(res.url).pathname}`);return res.json();
}
const task={title:'same project',project_id:'shared-name',requires_approval:true,payload:{kind:'build_test',command:'test',args:[],env:{}}};
const post=body=>({method:'POST',body});
async function checkSubmissions(a,b,anon,workspace,bearer) {
  const path='/v1/task-submissions', key='a1'.repeat(16);
  const cmd={action:'submit',key,task:{...task,title:'deduplication test'}};
  const lookup={action:'lookup',key};
  const call=(user,body)=>user.call(path,post(body));
  assert.equal((await call(anon,cmd)).status,401);
  assert.equal((await anon.call(workspace+path,{...post(lookup),headers:bearer})).status,401);
  assert.equal((await a.call(path,{...post(cmd),headers:{'X-Orch-Session':b.account.guard}})).status,403);
  for(const bad of ['',key.toUpperCase(),key.slice(1),key+'0',key+key,'.'.repeat(32)]) {
    assert.equal((await call(a,{...cmd,key:bad})).status,400);
  }
  assert.equal((await call(a,{...lookup,task})).status,400);
  assert.equal((await call(a,lookup)).status,404);
  const responses=await Promise.all(Array.from({length:6},()=>call(a,cmd)));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,200,200,200,200,201]);
  const rows=await Promise.all(responses.map(r=>r.json()));
  const original=rows[0].task;
  assert.equal(rows.filter(r=>r.created).length,1);
  assert.ok(rows.every(r=>r.key===key && r.task.task_id===original.task_id));
  assert.equal((await call(a,{...cmd,task:{...cmd.task,max_retries:1}})).status,409);
  assert.equal((await call(b,lookup)).status,404);
  const other=await ok(await call(b,cmd),201);
  assert.notEqual(other.task.task_id,original.task_id);
  const child={...cmd,key:'b2'.repeat(16),task:{...cmd.task,depends_on:[original.task_id,original.task_id]}};
  assert.equal((await ok(await call(a,child),201)).task.state,'blocked_by_dependencies');
  await ok(await a.call('/v1/tasks/'+original.task_id+'/approve',post({approved:false})));
  for(const body of [cmd,lookup,child]) {
    const saved=await ok(await call(a,body));
    assert.equal(saved.created,false);
    assert.equal(saved.task.state,'cancelled');
  }
  assert.deepEqual(await ok(await call(b,lookup)),{...other,created:false});
  await checkWorkflowSubmissions(a,b,anon,workspace,bearer,key);
  return lookup;
}
async function checkWorkflowSubmissions(a,b,anon,workspace,bearer,key) {
  const path='/v1/workflow-submissions';
  const call=(user,body)=>user.call(path,post(body));
  const lookup={action:'lookup',key};
  const steps=[{step_key:'后续',after_steps:['前置',' 前置 '],task},
    {step_key:' 前置 ',task:{...task,title:'workflow root',payload:{...task.payload,args:['raw\ntext','\0']}}}];
  const workflow={workflow_name:'恢复检查',steps},cmd={action:'submit',key,workflow};
  assert.equal((await call(anon,cmd)).status,401);
  assert.equal((await anon.call(workspace+path,{...post(lookup),headers:bearer})).status,401);
  assert.equal((await a.call(path,{...post(cmd),headers:{'X-Orch-Session':b.account.guard}})).status,403);
  assert.equal((await call(a,{...lookup,workflow})).status,400);
  assert.equal((await call(a,{...lookup,key:key.toUpperCase()})).status,400);
  assert.equal((await call(a,lookup)).status,404,'task and workflow numbers are separate');
  for(const bad of [
    {...workflow,workflow_name:'bad\0name'},
    {...workflow,steps:[...steps,{step_key:'z',task:{...task,depends_on:['not-found']}}]},
    {...workflow,steps:[{step_key:'many',task:{...task,depends_on:Array(4097).fill('x')}}]},
    {...workflow,steps:[{step_key:'large',task:{...task,title:'x'.repeat(1536*1024)}}]}
  ]) {
    const res=await call(a,{...cmd,workflow:bad});
    assert.equal(res.status,422);
    if(bad.steps[0].step_key==='large') assert.match((await res.json()).error,/1536 KiB/);
    if(bad.steps[0].step_key==='many') assert.match((await res.json()).error,/4096/);
  }
  assert.equal((await call(a,lookup)).status,404);
  const writes=await Promise.all(Array.from({length:6},()=>call(a,cmd)));
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,200,200,200,200,201]);
  const rows=await Promise.all(writes.map(r=>r.json()));
  assert.equal(rows.filter(r=>r.created).length,1);
  const first=rows[0].workflow;
  for(const row of rows) assert.deepEqual(row.workflow,first);
  assert.deepEqual(first.tasks.map(t=>t.state),['awaiting_approval','blocked_by_dependencies']);
  assert.deepEqual(first.tasks[0].req.payload.args,['raw\ntext','\0']);
  assert.deepEqual(first.tasks[1].req.depends_on,[first.step_task_ids['前置']]);
  assert.equal((await call(a,{...cmd,workflow:{...workflow,steps:[...steps].reverse()}})).status,409);
  assert.equal((await call(b,lookup)).status,404);
  const other=await ok(await call(b,cmd),201);
  assert.notEqual(other.workflow.workflow_id,first.workflow_id);
  await ok(await a.call('/v1/tasks/'+first.step_task_ids['前置']+'/approve',post({approved:false})));
  for(const body of [cmd,lookup]) {
    const saved=await ok(await call(a,body));
    assert.equal(saved.created,false);
    assert.equal(saved.workflow.workflow_id,first.workflow_id);
    assert.deepEqual(saved.workflow.step_task_ids,first.step_task_ids);
    assert.deepEqual(saved.workflow.tasks.map(t=>t.state),['cancelled','cancelled']);
  }
  assert.deepEqual(await ok(await call(b,lookup)),{...other,created:false});
  const limit={action:'submit',key:'3c'.repeat(16),workflow:{workflow_name:'large',steps:
    Array.from({length:64},(_,i)=>({step_key:String(i),after_steps:i?[String(i-1)]:[],
      task:{...task,title:'x'.repeat(16384)}}))}};
  const big=await ok(await call(a,limit),201);
  const read=await ok(await call(a,{action:'lookup',key:limit.key}));
  assert.equal(big.workflow.tasks.length,64);
  assert.deepEqual(read.workflow.step_task_ids,big.workflow.step_task_ids);
  assert.equal(read.workflow.tasks[63].req.title.length,16384);
  assert.equal(read.workflow.tasks[63].state,'blocked_by_dependencies');
  console.log('PASS: atomic DAG, 6-way replay, scopes, isolation, conflict, cancellation, size limits and 64-step readback');
}
try {
  const a=new LocalUser(origin), b=new LocalUser(origin), anon=new LocalUser(origin);
  assert.equal(await (await anon.call('/')).text(),readFileSync(join(root,'apps/web/dist/index.html'),'utf8'));
  assert.equal((await anon.call('/v1/tasks',{headers:{Authorization:'Bearer unused-legacy-fixture-token'}})).status,401);
  await createProductionOps({repoRoot:root,env:{}}).verifyPublicAndMcpGate({originUrl:origin,browserOrigin:origin,releaseId});
  assert.equal((await anon.call('/auth/login',{method:'POST',headers:{Origin:'https://other.invalid'}})).status,403);
  const invalid=async alter=>{
    const start=await anon.call('/auth/login',{method:'POST'});
    assert.equal(start.status,303);
    const url=new URL(start.headers.get('Location'));url.searchParams.set('subject','A');
    const cb=new URL((await fetch(url,{redirect:'manual'})).headers.get('Location'));
    const original=cb.pathname+cb.search;
    alter(cb.searchParams);
    assert.equal((await anon.call(cb.pathname+cb.search)).headers.get('Location'),'/?login=failed');
    assert.equal((await anon.call(original)).headers.get('Location'),'/?login=failed');
    assert.equal((await ok(await anon.call('/auth/session'))).session,null);
  };
  await invalid(q=>q.append('code','duplicate'));await invalid(q=>q.set('state','wrong'));await invalid(q=>q.set('error','cancelled'));
  await a.login('A');await b.login('B');
  assert.notEqual(a.account.workspace,b.account.workspace);
  await checkLoomEnrollment({fixture,a,b,anon,ok,post});
  const A=`/w/${a.account.workspace}`, B=`/w/${b.account.workspace}`;
  await checkR2Leases({a,b,ok,post});
  const mine=await ok(await a.call('/v1/tasks',post(task)),201);
  for(const path of ['/v1/tasks?limit=abc','/v1/tasks?limit=1&limit=2',
    '/v1/tasks/'+mine.task_id+'/events?after_seq=-2','/v1/tasks/'+mine.task_id+'/events?after_seq=1&after_seq=1'])
    assert.equal((await a.call(path)).status,400);
  assert.equal((await a.call('/v1/tasks',post('{'))).status,400);
  assert.equal((await a.call('/v1/tasks',post('x'.repeat(2*1024*1024+1)))).status,413);
  assert.equal((await ok(await a.call('/v1/task-inbox'))).tasks[0].id,mine.task_id);
  assert.deepEqual((await ok(await b.call('/v1/task-inbox'))).tasks,[]);
  assert.equal((await b.call(`/v1/tasks/${mine.task_id}`)).status,404);
  assert.equal((await b.call(`/v1/tasks/${mine.task_id}/approve`,post({approved:true}))).status,400);
  assert.equal((await b.call(`/v1/tasks/${mine.task_id}/review`,post({reviewed:true}))).status,404);
  assert.equal((await a.call('/v1/tasks',{headers:{'X-Orch-Hub-Id':b.account.workspace}})).status,403);
  assert.equal((await b.call('/v1/tasks',{...post(task),headers:{'X-Orch-Session':a.account.guard}})).status,403);
  assert.equal((await a.call('/v1/tasks',{...post(task),headers:{Origin:'http://other.invalid'}})).status,403);
  assert.equal((await b.call(A+'/v1/tasks',post(task))).status,401);
  assert.equal((await ok(await a.call(`/v1/tasks/${mine.task_id}`))).state,'awaiting_approval');
  const acc={account_id:'same-account',provider:'generic_o_auth',label:'Only A',scopes:['*'],priority:10,
    quota_window_secs:86400,quota_limit:1,secret_payload:'local-fixture-only'};
  const registered=await ok(await a.call('/v1/accounts',post(acc)),201);
  const lease={provider:acc.provider,scopes:['read'],ttl_secs:60};
  assert.equal((await b.call('/v1/accounts/lease',post(lease))).status,422);
  const leases=await Promise.all([a.call('/v1/accounts/lease',post(lease)),a.call('/v1/accounts/lease',post(lease))]);
  assert.deepEqual(leases.map(r=>r.status).sort(),[200,422]);
  assert.equal((await ok(leases.find(r=>r.ok))).account_id,acc.account_id);
  const cooled=await ok(await a.call('/v1/accounts/cooldown',post({account_id:acc.account_id,cooldown_secs:90})));
  assert.equal(cooled.quota_used,1);
  assert.match(registered.credential_revision,/^[a-f0-9]{64}$/);
  assert.equal(cooled.credential_revision,registered.credential_revision);
  assert.equal((await ok(await a.call('/v1/accounts')))[0].cooldown_until_ms,cooled.cooldown_until_ms);
  assert.equal((await a.call('/v1/accounts',post({...acc,provider:'google',secret_payload:'{"client_id":"incomplete"}'}))).status,400);
  await ok(await b.call('/v1/accounts',post({...acc,label:'Only B'})),201);
  const edit=(user,body)=>user.call('/v1/account-changes',post(body));
  const race=async body=>{
    const responses=await Promise.all([edit(a,body),edit(a,body)]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
    return ok(responses.find(r=>r.ok));
  };
  const rotate={operation:'rotate',account_id:acc.account_id,provider:acc.provider,
    expected_revision:registered.credential_revision,secret_payload:acc.secret_payload};
  assert.equal((await edit(anon,rotate)).status,401);
  assert.equal((await edit(b,rotate)).status,409);
  assert.equal((await edit(a,{...rotate,scopes:['*']})).status,400);
  const rotated=await race(rotate);
  assert.notEqual(rotated.credential_revision,registered.credential_revision);
  for(const field of ['label','scopes','priority','quota_limit','quota_used','quota_reset_at_ms','cooldown_until_ms'])
    assert.deepEqual(rotated[field],cooled[field]);
  assert.equal((await edit(a,{operation:'cooldown',account_id:acc.account_id,
    expected_revision:registered.credential_revision,cooldown_secs:120})).status,409);
  const remove={operation:'remove',account_id:acc.account_id,expected_revision:rotated.credential_revision};
  assert.equal((await edit(b,remove)).status,409);
  assert.equal((await race(remove)).removed,true);
  assert.equal((await edit(a,{...rotate,expected_revision:rotated.credential_revision})).status,409);
  assert.deepEqual(await ok(await a.call('/v1/accounts')),[]);
  const recreated=await race({operation:'create',account:acc});
  assert.notEqual(recreated.credential_revision,rotated.credential_revision);
  assert.equal((await edit(a,remove)).status,409);
  assert.equal((await ok(await b.call('/v1/accounts')))[0].label,'Only B');
  await ok(await b.call('/v1/accounts/'+acc.account_id,{method:'DELETE'}));
  assert.equal((await ok(await a.call('/v1/accounts')))[0].label,'Only A');
  const label='仓库 %20?';
  for(const account_id of [label,encodeURIComponent(label)]) await ok(await b.call('/v1/accounts',post({...acc,account_id})),201);
  assert.deepEqual(await ok(await b.call('/v1/accounts/'+encodeURIComponent(label),{method:'DELETE'})),{account_id:label,removed:true});
  assert.deepEqual((await ok(await b.call('/v1/accounts'))).map(r=>r.account_id),[encodeURIComponent(label)]);
  const key='/v1/snapshots/snapshots/'+encodeURIComponent('项目 A+1')+'/latest.bundle.json';
  for(const part of ['%252e%252e','%FF','%23','CON.txt'])
    assert.equal((await a.call('/v1/snapshots/snapshots/'+part+'/latest.bundle.json',{method:'PUT',body:'invalid'})).status,400);
  const size=32*1024*1024, boundary='/v1/snapshots/snapshots/limits/latest.bundle.json';
  assert.equal((await ok(await a.call(boundary,{method:'PUT',body:'z'.repeat(size)}))).bytes,size);
  assert.equal((await a.call(boundary,{method:'PUT',body:'z'.repeat(size+1)})).status,413);
  const prior=await a.call(boundary);
  assert.equal(prior.status,200);
  let received=0;
  for await(const chunk of prior.body) received+=chunk.byteLength;
  assert.equal(received,size);
  await ok(await a.call(key,{method:'PUT',body:'A'}));assert.equal((await b.call(key)).status,404);
  await ok(await b.call(key,{method:'PUT',body:'B'}));assert.equal(await (await a.call(key)).text(),'A');
  assert.equal((await anon.call(A+key)).status,401);
  const grant={label:'fixture',scopes:['tasks_read'],ttl_secs:600};
  const {mcp_token,token_id}=await ok(await a.call('/v1/mcp/tokens',post(grant)),201);
  const rpc={...post({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),headers:{Authorization:`Bearer ${mcp_token}`}};
  assert.ok((await ok(await anon.call(A+'/mcp',rpc))).result.tools.length);
  const fullWidth='18446744073709551615';
  const raw='{"jsonrpc":"2.0","id":'+fullWidth+',"method":"tools/call","params":{"name":"tasks_status","arguments":{"task_id":"'+mine.task_id+'","after_seq":'+fullWidth+'}}}';
  const full=await anon.call(A+'/mcp',{...rpc,body:raw,headers:{...rpc.headers,'Content-Type':'application/json'}});
  assert.equal(full.status,200);
  const wire=await full.text();
  assert.ok(wire.includes('"id":'+fullWidth));
  assert.deepEqual(JSON.parse(JSON.parse(wire).result.content[0].text).events,[]);
  assert.equal((await anon.call(B+'/mcp',rpc)).status,401);
  const path='/v1/mcp/tokens',revoke=user=>user.call(path+'/'+token_id,{method:'DELETE'}).then(r=>ok(r));
  const same=await ok(await a.call(path,post(grant)),201);
  assert.notEqual(same.token_id,token_id);
  const clients=await ok(await a.call(path));
  assert.ok(!JSON.stringify(clients).includes('orch_mcp_'));
  for(const client of clients)
    assert.deepEqual(Object.keys(client).sort(),['expires_at_ms','label','scopes','token_id']);
  assert.deepEqual(clients.filter(c=>c.label==='fixture').map(c=>c.token_id).sort(),[token_id,same.token_id].sort());
  for(const prefix of ['',A]) {
    assert.equal((await anon.call(prefix+path,{headers:rpc.headers})).status,401);
    assert.equal((await anon.call(prefix+path+'/'+token_id,{headers:rpc.headers,method:'DELETE'})).status,401);
  }
  assert.equal((await a.call(path+'/bad-id',{method:'DELETE'})).status,400);
  assert.deepEqual(await revoke(b),{token_id,revoked:false});
  assert.ok((await ok(await anon.call(A+'/mcp',rpc))).result.tools.length);
  const receipts=await Promise.all([revoke(a),revoke(a)]);
  assert.deepEqual(receipts.map(r=>r.revoked).sort(),[false,true]);
  assert.ok(receipts.every(r=>r.token_id===token_id));
  assert.deepEqual(await revoke(a),{token_id,revoked:false});
  assert.equal((await ok(await anon.call(A+'/mcp',rpc))).error.code,-32003);
  const otherRpc={...rpc,headers:{Authorization:'Bearer '+same.mcp_token}};
  assert.ok((await ok(await anon.call(A+'/mcp',otherRpc))).result.tools.length);
  const {mcp_token:nodesA}=await ok(await a.call('/v1/mcp/tokens',post({label:'looms-a',scopes:['nodes_read'],ttl_secs:600})),201);
  const {mcp_token:nodesB}=await ok(await b.call('/v1/mcp/tokens',post({label:'looms-b',scopes:['nodes_read'],ttl_secs:600})),201);
  const loomsCall=tok=>({...post({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'looms_list',arguments:{}}}),headers:{Authorization:`Bearer ${tok}`}});
  const loomsRes=tok=>({...post({jsonrpc:'2.0',id:3,method:'resources/read',params:{uri:'orch://topology/looms'}}),headers:{Authorization:`Bearer ${tok}`}});
  const parsedLoomsA=JSON.parse((await ok(await anon.call(A+'/mcp',loomsCall(nodesA)))).result.content[0].text);
  const parsedLoomsB=JSON.parse((await ok(await anon.call(B+'/mcp',loomsCall(nodesB)))).result.content[0].text);
  assert.equal(parsedLoomsA.length,1);assert.equal(parsedLoomsB.length,1);
  assert.notEqual(parsedLoomsA[0].loomId,parsedLoomsB[0].loomId);
  assert.equal(parsedLoomsA[0].canExecute,false);assert.equal(parsedLoomsA[0].online,null);
  assert.ok((await ok(await anon.call(A+'/mcp',loomsRes(nodesA)))).result.contents[0].text.includes(parsedLoomsA[0].loomId));
  assert.equal((await anon.call(B+'/mcp',loomsCall(nodesA))).status,401);
  await checkDevices({a,b,anon,A,B,origin,ok,post,whenPaired:async()=>{
    if(process.argv.includes('--check-cli')) {
      const {checkCli}=await import('./worker-cli.mjs');
      await checkCli({root,origin,A,B,token:same.mcp_token,id:mine.task_id,a,ok,post,dir:fixture.dir});
    }
  }});
  const lookup=await checkSubmissions(a,b,anon,A,otherRpc.headers);
  const old=new LocalUser(origin);old.jar=new Map(a.jar);old.account=a.account;
  await ok(await a.call('/auth/logout',{method:'POST'}));
  assert.equal((await old.call('/v1/tasks')).status,401);
  const again=await a.login('A');assert.equal(again.workspace,old.account.workspace);
  assert.notEqual(again.guard,old.account.guard);
  assert.equal((await ok(await a.call('/v1/task-submissions',post(lookup)))).task.state,'cancelled');
  assert.equal((await ok(await a.call(`/v1/tasks/${mine.task_id}`))).task_id,mine.task_id);
  console.log('PASS: bundle, PKCE callback, CSRF, isolated Loom enrollment, two isolated workspaces, approvals, leases, MCP, R2, WS, logout and return');
}finally{await fixture.close();}
