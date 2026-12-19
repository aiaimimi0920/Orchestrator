// Optional real CLI against the disposable account Worker, never an existing Hub.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {promisify} from 'node:util';

export async function checkCli({root,origin,A,B,token,id,a,ok,post,dir}) {
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const cli=join(root,'target','debug',process.platform==='win32'?'orch-cli.exe':'orch-cli');
  async function execute(base,bearer,...args) {
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^ORCH_/i.test(k)));
    Object.assign(env,{ORCH_HUB_URL:base,ORCH_MCP_TOKEN:bearer,NO_PROXY:'127.0.0.1'});
    const {stdout}=await promisify(execFile)(cli,args,{env,windowsHide:true,timeout:10000});
    return JSON.parse(stdout);
  }
  const run=(workspace,...args)=>execute(origin+workspace,...args);
  assert.equal((await run(A,token,'status')).status,'ok');
  const tasks=await run(A,token,'tasks');
  assert.ok(tasks.some(task=>task.task_id===id));
  assert.deepEqual(await run(A,token,'children',id),[]);
  await assert.rejects(run(B,token,'tasks'),/HTTP 401/);
  await assert.rejects(run(A,token,'cancel',id),/missing scope/);
  assert.equal((await ok(await a.call('/v1/tasks/'+id))).state,'awaiting_approval');
  const issued=await ok(await a.call('/v1/mcp/tokens',post({
    label:'cli-fixture',scopes:['tasks_read','tasks_write','tasks_approve'],ttl_secs:300
  })),201);
  const create=async()=>await ok(await a.call('/v1/tasks',post({title:'CLI gate',requires_approval:true,
    payload:{kind:'build_test',command:'fixture-only',args:[],env:{}}})),201);
  const rejected=await create();
  assert.equal((await run(A,issued.mcp_token,'reject',rejected.task_id,'operator declined')).state,'cancelled');
  const cancelled=await create();
  assert.equal((await run(A,issued.mcp_token,'cancel',cancelled.task_id)).cancelled,true);
  await assert.rejects(run(A,issued.mcp_token,'cancel',cancelled.task_id),/was not cancelled/);
  const conditional=await create();
  const staleExpected=JSON.stringify({
    task_id:conditional.task_id,created_at_ms:conditional.created_at_ms,state:'queued',
    attempt:{turn_count:0,retry_count:0},assigned_node_id:null,session_id:null,pending_question:null
  });
  await assert.rejects(run(A,issued.mcp_token,'turn-action','--expected',staleExpected,conditional.task_id,'reject','stale'),/turn_action 409/);
  const condReceipt=await run(A,issued.mcp_token,'turn-action',conditional.task_id,'reject','conditional decline');
  assert.equal(condReceipt.action,'reject');
  assert.equal(condReceipt.target.state,'cancelled');
  console.log('PASS: real CLI public health, scoped tasks, u64 cursor, cross-workspace denial, reject, cancel and conditional turn-action');

  // The only paired node is offline. Do not leave executable work queued for
  // the WebSocket fixtures which follow.
  const key='a1'.repeat(16),lookup=['submission-lookup','task',key];
  const writer=async()=>ok(await a.call('/v1/mcp/tokens',post({
    label:'write-only',scopes:['tasks_write'],ttl_secs:300
  })),201);
  const first=await writer(),second=await writer();
  const submit=(client,...args)=>run(A,client.mcp_token,'--submission-key',key,...args);
  const cmd=['dispatch-cmd','demo','fixture-only','--submission-key','as-argument'];
  // Let workerd commit, then drop the response before the CLI sees a byte.
  // Never use an incoming host, target or credential to select the upstream.
  let committed, hits=0, relayError;
  const relay=createServer(async(req,res)=>{
    try {
      if(++hits!==1 || req.url!=='/mcp' || req.method!=='POST') throw Error('unexpected CLI retry or endpoint');
      const body=await new Response(req).text();
      const rpc=await ok(await fetch(origin+A+'/mcp',{method:'POST',body,redirect:'error',
        headers:{Authorization:'Bearer '+first.mcp_token,'Content-Type':'application/json'},signal:AbortSignal.timeout(6000)}));
      committed=JSON.parse(rpc.result.content[0].text);
      assert.equal(committed.created,true);
    } catch(e) {relayError=e;}
    finally {res.destroy();}
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  let recovery;
  try {
    await assert.rejects(execute('http://127.0.0.1:'+relay.address().port,first.mcp_token,...cmd),e=>{
      recovery=e.stderr.match(/submission-lookup task ([a-f0-9]{32})\b/)?.[1];
      return !e.stdout && !!recovery;
    });
  } finally {await new Promise(resolve=>relay.close(resolve));}
  if(relayError) throw relayError;
  assert.equal(hits,1);
  assert.equal(recovery,committed.key);
  assert.deepEqual(await run(A,first.mcp_token,'submission-lookup','task',recovery),committed.task);
  assert.deepEqual(await run(A,first.mcp_token,'--submission-key',recovery,...cmd),committed.task);
  await run(A,issued.mcp_token,'cancel',committed.task.task_id);
  console.log('PASS: CLI lost a committed DO response, recovered by original key, no fallback or second task');
  const rows=await Promise.all([submit(first,...cmd),submit(first,...cmd)]);
  assert.deepEqual(rows[0],rows[1]);
  assert.deepEqual(Object.keys(rows[0]).sort(),['state','task_id']);
  assert.equal(rows[0].state,'queued');
  assert.deepEqual(await run(A,first.mcp_token,...lookup),rows[0]);
  await assert.rejects(run(A,second.mcp_token,...lookup),/submission 404/);
  await assert.rejects(run(A,token,...lookup),/missing scope/);
  await assert.rejects(run(B,first.mcp_token,...lookup),/HTTP 401/);
  await assert.rejects(submit(first,...cmd,'different'),/submission 409/);
  const child=await submit(second,'spawn','--','fixture-only');
  assert.notEqual(child.task_id,rows[0].task_id);
  for(const row of [rows[0],child]) await run(A,issued.mcp_token,'cancel',row.task_id);
  assert.equal((await run(A,first.mcp_token,...lookup)).state,'cancelled');
  const file=join(dir,'workflow.json');
  const task={title:'private',requires_approval:true,payload:{kind:'build_test',command:'fixture-only',args:[],env:{}}};
  writeFileSync(file,JSON.stringify({workflow_name:'private',steps:[
    {step_key:'private-first',task},{step_key:'second',after_steps:['private-first'],task}
  ]}),{flag:'wx'});
  const dag=await submit(first,'workflow-submit',file);
  assert.deepEqual(await submit(first,'workflow-submit',file),dag);
  const check=await run(A,first.mcp_token,'submission-lookup','workflow',key);
  assert.deepEqual(check,{workflow_id:dag.workflow_id,tasks:dag.tasks});
  assert.ok(!JSON.stringify(check).includes('private'));
  await run(A,issued.mcp_token,'reject',dag.step_task_ids['private-first']);
  await ok(await a.call('/v1/mcp/tokens/'+first.token_id,{method:'DELETE'}));
  await assert.rejects(run(A,first.mcp_token,...lookup),/inactive MCP authority/);
  console.log('PASS: real CLI keyed command, spawn, DAG, lookup, write-only receipts, same-label isolation and revocation');
}
