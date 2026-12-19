import assert from 'node:assert/strict';
import {once} from 'node:events';
import {silentConnection} from './silent-connection.mjs';
function eventWithin(socket,event,label,ms=5000) {
  const result=once(socket,event,{signal:AbortSignal.timeout(ms)})
    .catch(cause=>{throw Error('Local WS failed: '+label,{cause});});
  // Attach a handler immediately; a paired HTTP request may finish later.
  result.catch(()=>{});
  return result;
}
export async function checkDevices({a,b,anon,A,B,origin,ok,post,whenPaired}) {
  const profile={node_id:'same-node',display_name:'test',os:'windows',tags:['herdr:v1:agent:codex:demo'],agents:['codex'],apps:[],
    workspaces:[{project_id:'demo',is_primary_worktree:true,root_path:'C:/demo'}],
    lan:{lan_segment_id:'local',local_ips:[]},metrics:{cpu_usage_pct:1,free_mem_mib:1000,free_disk_gib:10,
      active_tasks:0,max_concurrency:4},online:false,last_heartbeat_ms:0};
  const {pairing_code}=await ok(await a.call('/v1/pairing/codes',post({label:'A',ttl_secs:60})));
  const complete=prefix=>anon.call(prefix+'/v1/pairing/complete',post({pairing_code,profile}));
  assert.equal((await complete(B)).status,400);
  for(const node_id of ['ws','..','wrong/path',' bad '])
    assert.equal((await anon.call(A+'/v1/pairing/complete',post({pairing_code,profile:{...profile,node_id}}))).status,400);
  const name='测试 设备%20';
  const extra=await ok(await a.call('/v1/pairing/codes',post({label:'encoded',ttl_secs:60})));
  await ok(await anon.call(A+'/v1/pairing/complete',post({pairing_code:extra.pairing_code,profile:{...profile,node_id:name}})));
  assert.deepEqual(await ok(await a.call('/v1/nodes/'+encodeURIComponent(name),{method:'DELETE'})),{node_id:name,removed:true});
  const {node_token}=await ok(await complete(A));
  assert.equal((await complete(A)).status,400);
  await whenPaired?.();
  const connect=async prefix=>{
    const ws=new WebSocket(origin.replace('http:','ws:')+prefix+'/v1/nodes/ws');
    await once(ws,'open',{signal:AbortSignal.timeout(6000)});
    return ws;
  };
  const join=async prefix=>{
    const ws=await connect(prefix);
    ws.send(JSON.stringify({type:'authenticate',attempt_version:1,node_id:profile.node_id,node_token,profile}));
    return ws;
  };
  const other=await join(B);
  assert.equal((await once(other,'close',{signal:AbortSignal.timeout(6000)}))[0].code,4001);
  for(const payload of ['{',new Uint8Array([0])]) {
    const malformed=await connect(A);
    const denied=eventWithin(malformed,'close','malformed '+typeof payload,3000);
    malformed.send(payload);
    assert.equal((await denied)[0].code,4001);
  }
  const silent=await silentConnection(origin+A+'/v1/nodes/ws');
  const ws=await join(A);
  try {
    const [event]=await once(ws,'message',{signal:AbortSignal.timeout(6000)});
    assert.equal(JSON.parse(event.data).type,'welcome');
    for(const attempt_version of [undefined,0,2]) {
      const old=await connect(A), denied=eventWithin(old,'close','incompatible handshake');
      old.send(JSON.stringify({type:'authenticate',attempt_version,node_id:profile.node_id,node_token,profile}));
      const [close]=await denied;
      assert.equal(close.code,4001);
      assert.match(close.reason,/attempt_version=1/);
    }
    assert.equal((await ok(await a.call('/v1/nodes')))[0].online,true);
    assert.deepEqual(await ok(await b.call('/v1/nodes')),[]);
    const dispatch=once(ws,'message',{signal:AbortSignal.timeout(6000)});
    const receipt=await ok(await a.call('/v1/tasks',post({title:'verify snapshot ticket',project_id:'项目 A+1',
      payload:{kind:'build_test',command:'fixture-only',args:[],env:{}}})),201);
    const [delivery]=await dispatch, task=JSON.parse(delivery.data).task;
    const ticket=task.granted_leases.find(g=>g.credential_kind==='presigned_download_url').credential_value;
    assert.ok(ticket.startsWith('/v1/snapshots/snapshots/'+encodeURIComponent('项目 A+1')+'/'));
    const detail=await ok(await a.call('/v1/tasks/'+task.task_id));
    const entry=(await ok(await a.call('/v1/tasks'))).find(t=>t.task_id===task.task_id);
    for (const record of [receipt,detail,entry]) {
      assert.equal(record.task_id,task.task_id);
      assert.equal(record.granted_leases.length,task.granted_leases.length);
      assert.ok(record.granted_leases.every(g=>g.credential_value===''));
      assert.ok(!JSON.stringify(record).includes(ticket));
    }
    assert.equal(await (await anon.call(A+ticket)).text(),'A');
    assert.equal((await anon.call(B+ticket)).status,401);

    // Verify Herdr-inspired session flow on Edge DO: delegated MCP token, awaiting_input, terminal pull, reply & child task isolation
    const agentDispatch=once(ws,'message',{signal:AbortSignal.timeout(6000)});
    const parent=await ok(await a.call('/v1/tasks',post({title:'edge interactive agent',project_id:'demo',requires_approval:true,
      payload:{kind:'agent_dispatch',agent:'codex',prompt:'audit auth',session_mode:'herdr_interactive'}})),201);
    assert.equal(parent.state,'awaiting_approval');
    const turn=(task,kind,args={},client=a)=>client.call(`/v1/tasks/${task.task_id}/turn-action`,post({
      expected:{task_id:task.task_id,created_at_ms:task.created_at_ms,state:task.state,
        attempt:{turn_count:task.session?.turn_count??0,retry_count:task.retry_count},
        assigned_node_id:task.assigned_node_id,session_id:task.session?.session_id,pending_question:task.session?.pending_question},
      action:{kind,...args}}));
    assert.equal((await turn(parent,'approve',{approved:true},b)).status,404);
    assert.equal((await turn(parent,'approve',{approved:true,unexpected:true})).status,400);
    const approved=await ok(await turn(parent,'approve',{approved:true}));
    assert.equal(approved.action,'approve');
    assert.equal(approved.target.state,'dispatched');
    assert.equal((await turn(parent,'cancel')).status,409);
    const [agentFrameRaw]=await agentDispatch, agentFrame=JSON.parse(agentFrameRaw.data);
    const handle=agentFrame.task.session.session_id;
    assert.match(handle,/^hc1:[0-9a-f]{32}$/);
    assert.ok(agentFrame.delegated_mcp_token?.startsWith('orch_mcp_ask1_'));
    const storedBefore=await ok(await a.call(`/v1/tasks/${parent.task_id}`));
    assert.ok(!JSON.stringify(storedBefore).includes(agentFrame.delegated_mcp_token),'delegated token must never be persisted');

    const rpc=async(token,name,args)=>ok(await anon.call(A+'/mcp',{
      ...post({jsonrpc:'2.0',id:10,method:'tools/call',params:{name,arguments:args}}),
      headers:{Authorization:'Bearer '+token}}));
    const ask=(token,id)=>rpc(token,'tasks_request_input',{task_id:id,question:'Approve schema?'});
    assert.equal((await ask(agentFrame.delegated_mcp_token,task.task_id)).error.code,-32003);
    const question=await ask(agentFrame.delegated_mcp_token,parent.task_id);
    assert.deepEqual(JSON.parse(question.result.content[0].text),{task_id:parent.task_id,state:'dispatched'});
    assert.equal((await ask(agentFrame.delegated_mcp_token,parent.task_id)).error.code,-32003);
    assert.equal((await a.call('/v1/tasks/'+parent.task_id+'/reply',post({message:'too soon'}))).status,400);
    ws.send(JSON.stringify({type:'task_state_update',task_id:parent.task_id,state:'awaiting_input',exit_code:null,
      attempt:{turn_count:0,retry_count:0},summary:'fallback question',session_id:handle,ts_ms:Date.now()}));
    const inboxA=await until(async()=>await ok(await a.call('/v1/task-inbox?view=input')),v=>v.tasks.length>0);
    assert.equal(inboxA.tasks[0].id,parent.task_id);
    assert.equal(inboxA.tasks[0].question,'Approve schema?');
    assert.equal((await b.call(`/v1/tasks/${parent.task_id}/reply`,post({message:'spoof'}))).status,400);

    for(const body of [{lines:null},{lines:-1},{lines:4294967296},'bad-json',[]])
      assert.equal((await a.call('/v1/tasks/'+parent.task_id+'/terminal',post(body))).status,400);
    const termFrameP=once(ws,'message',{signal:AbortSignal.timeout(6000)});
    const paused=await ok(await a.call('/v1/tasks/'+parent.task_id));
    assert.equal((await ok(await turn(paused,'terminal',{lines:40}))).action,'terminal');
    assert.equal(JSON.parse((await termFrameP)[0].data).type,'read_terminal');
    ws.send(JSON.stringify({type:'terminal_snapshot',task_id:parent.task_id,attempt:{turn_count:0,retry_count:0},screen:'hc live screen line 1',osc_status:'blocked',ts_ms:Date.now()}));
    await until(async()=>await ok(await a.call('/v1/tasks/'+parent.task_id)),v=>v.session.last_screen==='hc live screen line 1');

    const writeOnly=await ok(await a.call('/v1/mcp/tokens',post({label:'capture',scopes:['tasks_write'],ttl_secs:300})),201);
    const operator=await ok(await a.call('/v1/mcp/tokens',post({label:'child-test',scopes:['tasks_write','nodes_read','tasks_read'],ttl_secs:300})),201);
    const capture=once(ws,'message',{signal:AbortSignal.timeout(6000)});
    const ack=await rpc(writeOnly.mcp_token,'tasks_terminal_read',{task_id:parent.task_id});
    assert.deepEqual(JSON.parse(ack.result.content[0].text),{task_id:parent.task_id,state:'awaiting_input'});
    assert.equal(JSON.parse((await capture)[0].data).type,'read_terminal');
    const gated={title:'no delegation',requires_approval:true,
      payload:{kind:'agent_dispatch',agent:'codex',prompt:'synthetic only'}};
    const leased={title:'no lease',requires_approval:true,
      payload:{kind:'build_test',command:'fixture-only',args:[],env:{}},
      resource_leases:[{provider:'generic_o_auth',scopes:['read']}]};
    const list=async()=>await ok(await a.call('/v1/tasks'));
    const before=(await list()).length;
    for(const [token,name,args] of [
      [writeOnly.mcp_token,'tasks_dispatch',gated],
      [writeOnly.mcp_token,'tasks_reply',{task_id:parent.task_id,message:'no delegation'}],
      [agentFrame.delegated_mcp_token,'tasks_dispatch',leased],
      [agentFrame.delegated_mcp_token,'workflows_submit_dag',{workflow_name:'forbidden step',
        steps:[{step_key:'first',task:gated},{step_key:'second',after_steps:['first'],task:leased}]}],
    ]) assert.equal((await rpc(token,name,args)).error.code,-32003);
    assert.equal((await list()).length,before);

    assert.equal((await rpc(agentFrame.delegated_mcp_token,'tasks_dispatch',gated)).error.code,-32003);
    assert.equal((await rpc(operator.mcp_token,'tasks_dispatch',leased)).error.code,-32003);
    const child=await ok(await anon.call(A+'/mcp',{...post({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'tasks_dispatch',
      arguments:{title:'edge child task',parent_task_id:parent.task_id,payload:{kind:'build_test',command:'echo',args:['ok'],env:{}}}}}),
      headers:{Authorization:`Bearer ${operator.mcp_token}`}}));
    assert.ok(!child.error);
    const children=await ok(await a.call(`/v1/tasks/${parent.task_id}/children`));
    assert.equal(children.length,1);
    assert.equal((await ok(await b.call(`/v1/tasks/${parent.task_id}/children`))).length,0);

    // A stale user cannot resume a different question, even within a turn.
    const altered={...paused,session:{...paused.session,pending_question:'different'}};
    assert.equal((await turn(altered,'reply',{message:'wrong question'})).status,409);
    // Drain child dispatch frame if buffered, then race two tabs for turn #1.
    const resumeP=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('timed out waiting for resumed dispatch_task')),6000);
      const onMsg=ev=>{
        const f=JSON.parse(ev.data);
        if(f.type==='dispatch_task' && f.task.task_id===parent.task_id) {
          clearTimeout(timer); ws.removeEventListener('message',onMsg); resolve(f);
        }
      };
      ws.addEventListener('message',onMsg);
    });
    const race=await Promise.all(['first','second'].map(message=>turn(paused,'reply',{message})));
    assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
    const turnReceipt=await ok(race.find(r=>r.ok));
    assert.equal(turnReceipt.action,'reply');
    assert.equal(turnReceipt.target.attempt.turn_count,1);
    assert.ok(!JSON.stringify(turnReceipt).includes('orch_mcp_'));
    const resumedFrame=await resumeP, resumedTask=resumedFrame.task;
    assert.ok(resumedFrame.delegated_mcp_token!==agentFrame.delegated_mcp_token);
    assert.equal((await ask(agentFrame.delegated_mcp_token,parent.task_id)).error.code,-32003);
    assert.equal((await ask(operator.mcp_token,parent.task_id)).result.isError,true);
    assert.equal((await a.call('/v1/tasks/'+parent.task_id+'/request-input',post({question:'not a worker'}))).status,400);
    assert.equal(resumedTask.session.turn_count,1);
    assert.equal(resumedTask.session.session_id,handle);
    const send=(type,turn_count,extra)=>ws.send(JSON.stringify({type,task_id:parent.task_id,
      attempt:{turn_count,retry_count:0},ts_ms:Date.now(),...extra}));
    send('task_state_update',0,{state:'failed',exit_code:1,session_id:'stale'});
    send('terminal_snapshot',0,{screen:'wrong turn'});
    ws.send(JSON.stringify({type:'terminal_snapshot',task_id:parent.task_id,screen:'unversioned',ts_ms:Date.now()}));
    ws.send(JSON.stringify({type:'task_log',task_id:parent.task_id,stream:'stdout',message:'unversioned',ts_ms:Date.now()}));
    for (const turn of [0,1]) send('task_log_batch',turn,{entries:[
      {stream:'stdout',message:'fixture turn '+turn,ts_ms:0}]});
    ws.send(JSON.stringify({type:'heartbeat',node_id:profile.node_id,metrics:profile.metrics,
      workspaces:profile.workspaces,ts_ms:Date.now()}));
    send('task_state_update',1,{state:'running',ts_ms:0});
    const active=await until(async()=>ok(await a.call('/v1/tasks/'+parent.task_id)),v=>v.state==='running');
    const stale={...active,session:{...active.session,turn_count:0}};
    for(const kind of ['interrupt','terminal','cancel'])
      assert.equal((await turn(stale,kind,kind==='terminal'?{lines:80}:{})).status,409);
    assert.equal((await turn({...active,retry_count:1},'cancel')).status,409);
    const interrupt=eventWithin(ws,'message','interrupt');
    assert.equal((await ok(await turn(active,'interrupt'))).action,'interrupt');
    assert.deepEqual(JSON.parse((await interrupt)[0].data),{type:'interrupt_task',task_id:active.task_id,
      session_id:handle,attempt:{turn_count:1,retry_count:0}});
    assert.ok(active.updated_at_ms>=parent.created_at_ms,'state uses the Hub receipt clock');
    assert.equal(active.session.session_id,handle);
    assert.equal(active.session.last_screen,undefined);
    assert.equal(active.session.last_screen_at_ms,undefined);
    assert.equal(active.session.pending_question,undefined);
    const logs=await ok(await a.call('/v1/tasks/'+parent.task_id+'/events'));
    assert.deepEqual(logs.filter(e=>e.stream==='stdout').map(e=>e.message),['fixture turn 1']);
    assert.ok(logs.find(e=>e.stream==='stdout').timestamp_ms>=parent.created_at_ms,'batch uses the Hub receipt clock');
    const path='/v1/tasks/'+parent.task_id+'/events';
    const after=logs.at(-1).seq;
    const entries=Array.from({length:64},(_,i)=>({stream:'stdout',message:'日志 '+i,ts_ms:Date.now()}));
    entries[2].message+=' 多行\n'+String.fromCharCode(0)+'尾';
    send('task_log_batch',1,{entries});
    send('task_log_batch',1,{entries:entries.slice(0,6)});
    await until(async()=>ok(await a.call(path+'?after_seq='+after+'&tail=1&limit=1')),v=>v[0]?.message==='日志 5');
    const first=await a.call(path+'?after_seq='+after);
    assert.equal(first.headers.get('x-orch-events-more'),'true');
    const rows=await ok(first);
    assert.deepEqual(rows.map(e=>e.message),entries.map(e=>e.message));
    assert.equal(first.headers.get('x-orch-next-after-seq'),String(rows.at(-1).seq));
    const rest=await a.call(path+'?limit=6&after_seq='+rows.at(-1).seq);
    assert.equal(rest.headers.get('x-orch-events-more'),'false');
    assert.equal((await ok(rest)).length,6);
    const tail=await a.call(path+'?limit=2&tail=1&after_seq='+after);
    assert.equal(tail.headers.get('x-orch-events-earlier'),'true');
    assert.deepEqual((await ok(tail)).map(e=>e.message),['日志 4','日志 5']);
    for (const q of ['limit=0','limit=65','limit=3&limit=3','tail=2','tail=0&tail=1'])
      assert.equal((await a.call(path+'?'+q)).status,400);
    const status=await rpc(operator.mcp_token,'tasks_status',{task_id:parent.task_id,after_seq:after,limit:2});
    const page=JSON.parse(status.result.content[0].text);
    assert.equal(page.events_more,true);
    assert.deepEqual(page.events,rows.slice(0,2));
    assert.equal(page.next_after_seq,rows[1].seq);
    assert.deepEqual(await ok(await b.call(path+'?tail=1&limit=1')),[]);

    // Both native SQLite and the DO must traverse the actual task tree,
    // independently of the bounded list projection returned by /children.
    const grandchild=await ok(await a.call('/v1/tasks',post({title:'gated grandchild',
      parent_task_id:'  '+children[0].task_id+'  ',requires_approval:true,
      payload:{kind:'build_test',command:'fixture-only',args:[],env:{}}})),201);
    assert.equal(grandchild.req.parent_task_id,children[0].task_id);
    const submit=title=>a.call('/v1/tasks',post({title,payload:grandchild.req.payload})).then(res=>ok(res,201));
    assert.equal((await submit('fill fourth slot')).state,'dispatched');
    const waiting=await submit('wait for cancellation');
    assert.equal(waiting.state,'queued');
    assert.equal((await ok(await turn(active,'cancel'))).target.state,'cancelled');
    for(const id of [parent.task_id,children[0].task_id,grandchild.task_id]) {
      assert.equal((await ok(await a.call(`/v1/tasks/${id}`))).state,'cancelled');
    }
    assert.equal((await ok(await a.call(`/v1/tasks/${waiting.task_id}`))).state,'dispatched');
    const replaced=eventWithin(ws,'close','owner replacement');
    const next=await join(A);
    try {
      assert.equal(JSON.parse((await eventWithin(next,'message','replacement welcome'))[0].data).type,'welcome');
      assert.equal((await replaced)[0].code,4002);
      const failed=await ok(await a.call('/v1/tasks/'+waiting.task_id));
      assert.equal(failed.state,'failed');
      assert.equal((await turn({...failed,retry_count:1},'review',{reviewed:true})).status,409);
      assert.equal((await ok(await turn(failed,'review',{reviewed:true}))).reviewed,true);
      assert.equal((await turn(failed,'review',{reviewed:true})).status,409);
      assert.equal((await ok(await turn(failed,'review',{reviewed:false}))).reviewed,false);
      assert.equal((await ok(await a.call('/v1/nodes')))[0].metrics.active_tasks,0);
      // Replacement reports an idle channel whose cancellation was lost.
      // Neither stale inventory nor an arbitrary handle may cause control
      // of another host. Use the subsequent dispatch as an ordering fence.
      const owner={task_id:parent.task_id,session_id:handle,completed_turn:1};
      const report=entry=>next.send(JSON.stringify({type:'resident_inventory',owners:[entry]}));
      const release=eventWithin(next,'message','idle release');
      report({...owner,completed_turn:2});
      report({...owner,session_id:'hc1:'+'0'.repeat(32)});
      report(owner);
      assert.deepEqual(JSON.parse((await release)[0].data),{type:'cancel_task',task_id:parent.task_id,
        created_at_ms:parent.created_at_ms,session_id:handle,attempt:{turn_count:1,retry_count:0}});
      await checkSuccessfulRelease({a,b,next,ok,post,parent,turn});
      await checkAgentExpiry({a,anon,A,B,next,ok,post,rpc});
      const fresh=eventWithin(next,'message','dispatch after idle release');
      const last=await submit('disconnect after replacement');
      assert.equal(JSON.parse((await fresh)[0].data).task.task_id,last.task_id);
      assert.equal(last.state,'dispatched');
      await silent.receipt;
      assert.equal((await ok(await a.call('/v1/tasks/'+last.task_id))).state,'dispatched');
      next.close();
      await until(async()=>ok(await a.call('/v1/tasks/'+last.task_id)),r=>r.state==='failed');
      const pc=(await ok(await a.call('/v1/nodes')))[0];
      assert.equal(pc.online,false);
      assert.equal(pc.metrics.active_tasks,0);
    } finally {next.close();}
  } finally {ws.close();silent.close();}
}

async function checkAgentExpiry({a,anon,A,B,next,ok,post,rpc}) {
  for(const bad of [{label:'subagent:old'},{label:' '},{ttl_secs:1},{ttl_secs:2592001},
    {scopes:[]},{scopes:['tasks_write','tasks_write']}]) {
    const response=await a.call('/v1/mcp/tokens',post({label:'client',scopes:['tasks_read'],ttl_secs:60,...bad}));
    assert.equal(response.status,400);
  }
  // Use only a synthetic WebSocket peer. It does not launch a CLI.
  const dispatch=eventWithin(next,'message','headless grant');
  const task=await ok(await a.call('/v1/tasks',post({title:'delegated fixture',project_id:'demo',
    payload:{kind:'agent_dispatch',agent:'codex',prompt:'synthetic only'}})),201);
  const frame=JSON.parse((await dispatch)[0].data),token=frame.delegated_mcp_token;
  assert.equal(frame.task.task_id,task.task_id);
  assert.ok(token.startsWith('orch_mcp_agent1_'));
  const read=(prefix,token)=>anon.call(prefix+'/mcp',{...post({jsonrpc:'2.0',id:10,method:'tools/list',params:{}}),
    headers:{Authorization:'Bearer '+token}});
  assert.equal((await read(B,token)).status,401);
  assert.equal((await read(A,token.replace('agent1_','ask1_'))).status,401);
  const missing={task_id:task.task_id,ts_ms:Date.now()};
  next.send(JSON.stringify({...missing,type:'task_state_update',state:'failed',exit_code:1}));
  next.send(JSON.stringify({...missing,type:'terminal_snapshot',screen:'missing attempt'}));
  next.send(JSON.stringify({...missing,type:'task_log',stream:'stdout',message:'missing attempt'}));
  next.send(JSON.stringify({...missing,type:'task_log_batch',entries:[{stream:'stdout',message:'missing attempt',ts_ms:1}]}));
  next.send(JSON.stringify({...missing,type:'task_state_update',state:'running',attempt:{turn_count:0,retry_count:0}}));
  const running=await until(async()=>ok(await a.call('/v1/tasks/'+task.task_id)),r=>r.state==='running');
  assert.ok(!running.session.last_screen);
  assert.ok(!(await ok(await a.call('/v1/tasks/'+task.task_id+'/events'))).some(e=>e.message==='missing attempt'));
  assert.ok((await rpc(token,'nodes_list',{})).result);
  next.send(JSON.stringify({type:'task_state_update',task_id:task.task_id,attempt:{turn_count:0,retry_count:0},
    state:'succeeded',exit_code:0,summary:'done',ts_ms:Date.now()}));
  await until(async()=>ok(await a.call('/v1/tasks/'+task.task_id)),r=>r.state==='succeeded');
  assert.equal((await rpc(token,'nodes_list',{})).error.code,-32003);
  const late=await rpc(token,'tasks_dispatch',{title:'must not queue',requires_approval:true, payload:task.req.payload});
  assert.equal(late.error.code,-32003);
  assert.ok(!(await ok(await a.call('/v1/tasks'))).some(t=>t.req.title==='must not queue'));
  console.log('PASS: headless grant scoped to active assignment, inactive read/write denied, no cross-domain substitution');
}

async function checkSuccessfulRelease({a,b,next,ok,post,parent,turn}) {
  const t=await ok(await a.call('/v1/tasks',post({...parent.req,title:'release fixture'})),201);
  const dispatch=eventWithin(next,'message','release fixture');
  await ok(await turn(t,'approve',{approved:true}));
  const {task}=JSON.parse((await dispatch)[0].data);
  const path='/v1/tasks/'+task.task_id;
  const read=async()=>ok(await a.call(path));
  const owner={task_id:t.task_id,created_at_ms:t.created_at_ms,session_id:task.session.session_id,
    attempt:{turn_count:0,retry_count:0}};
  next.send(JSON.stringify({type:'task_state_update',task_id:t.task_id,attempt:owner.attempt,
    session_id:owner.session_id,state:'succeeded',exit_code:0,summary:'retained',ts_ms:Date.now()}));
  const success=await until(read,r=>r.state==='succeeded');
  assert.equal((await turn(success,'release',{},b)).status,404);
  const close=eventWithin(next,'message','close completed host');
  const ack=await ok(await turn(success,'release'));
  assert.equal(ack.target.resident_release,'requested');
  assert.deepEqual(JSON.parse((await close)[0].data),{type:'release_resident',owner});
  assert.equal((await turn(success,'reply',{message:'stale'})).status,409);
  assert.equal((await a.call(path+'/reply',post({message:'legacy'}))).status,400);
  assert.equal((await read()).session.resident_release,'requested');
  const report=owner=>next.send(JSON.stringify({type:'resident_host_exited',owner}));
  report({...owner,created_at_ms:owner.created_at_ms+1});
  for(let i=0;i<2;i++) {
    const recorded=eventWithin(next,'message','exit recorded');
    report(owner);
    assert.deepEqual(JSON.parse((await recorded)[0].data),{type:'resident_exit_recorded',owner});
  }
  const result=await read();
  assert.equal(result.state,'succeeded');
  assert.equal(result.summary,'retained');
  assert.equal(result.session.resident_release,'host_exited');
  console.log('PASS: real DO conditional turn race, control fences, host exit ACK and workspace isolation');
}

async function until(read,ready) {
  const deadline=Date.now()+4000;
  do {
    const result=await read();
    if(ready(result)) return result;
    await new Promise(resolve=>setTimeout(resolve,40));
  } while(Date.now()<deadline);
  throw Error('Timed out waiting for local worker acknowledgement');
}
