// Disconnected disposable preview only. The synthetic WS peer acknowledges
// its own fixture turns without ever running a command, CLI or model.
import assert from 'node:assert/strict';
import {once} from 'node:events';

export async function checkTurnTabs(page,origin) {
  if(origin!=='http://127.0.0.1:4893') throw Error('disposable browser preview required');
  const token='orch_dev_admin_token_change_me';
  const api=async(path,body)=>{
    const res=await fetch(origin+'/v1/'+path,{method:body?'POST':'GET',signal:AbortSignal.timeout(8000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    assert.ok(res.ok,`${path} HTTP ${res.status}`);
    return res.json();
  };
  assert.ok((await api('nodes')).every(n=>!n.online),'preview execution node must be offline');
  const node_id='synthetic-turn-peer',title='跨标签回复验收';
  const profile={node_id,display_name:node_id,os:'windows',agents:['custom_cli'],tags:['herdr:v1:agent:codex:demo'],apps:[],
    workspaces:[{project_id:'demo',root_path:'C:/demo',is_primary_worktree:true}],
    lan:{lan_segment_id:'local',local_ips:[]},metrics:{cpu_usage_pct:1,free_mem_mib:4000,free_disk_gib:20,
      active_tasks:0,max_concurrency:8},online:false,last_heartbeat_ms:0};
  const {pairing_code}=await api('pairing/codes',{label:'turn QA',ttl_secs:60});
  const {node_token}=await api('pairing/complete',{pairing_code,profile});
  const second=await page.context().browser().newPage();
  second.setDefaultTimeout(10000);
  const ws=new WebSocket(origin.replace('http:','ws:')+'/v1/nodes/ws');
  const event=type=>once(ws,type,{signal:AbortSignal.timeout(10000)})
    .catch(cause=>{throw Error('synthetic peer: missing '+type,{cause});});
  const dispatches=[];
  try {
    await event('open');
    const welcome=event('message');
    ws.send(JSON.stringify({type:'authenticate',attempt_version:1,node_id,node_token,profile}));
    assert.equal(JSON.parse((await welcome)[0].data).type,'welcome');
    ws.addEventListener('message',e=>{
      const {type,task}=JSON.parse(e.data);
      if(type!=='dispatch_task'||task.req.title!==title||task.assigned_node_id!==node_id) return;
      const turn_count=task.session.turn_count;
      dispatches.push(turn_count);
      ws.send(JSON.stringify({type:'task_state_update',task_id:task.task_id,attempt:{turn_count,retry_count:0},
        session_id:'synthetic-session',state:'awaiting_input',summary:'合成提问 '+turn_count,ts_ms:Date.now()}));
    });
    const {task_id}=await api('tasks',{title,pinned_node_id:node_id,
      payload:{kind:'agent_dispatch',agent:'custom_cli',prompt:'no execution'}});
    const url=origin+'/#task/'+task_id;
    await Promise.all([page.goto(url),second.goto(url)]);
    await second.locator('#token:visible').fill(token);
    await second.getByRole('button',{name:'连接并查看任务'}).click();
    for(const tab of [page,second]) {
      await tab.locator('#auto-refresh').evaluate(input=>{if(input.checked) input.click();});
      await tab.locator('#reply-input:visible').waitFor();
      await tab.locator('#reply-input').fill(tab===page?'旧页草稿':'本轮答复');
    }
    const send=async tab=>{
      const response=tab.waitForResponse(r=>r.url().endsWith('/turn-action'));
      await tab.locator('#reply-submit').click();
      return (await response).status();
    };
    const updated=async (tab,turn)=>{
      const question='合成提问 '+turn;
      const end=Date.now()+8000;
      while((await api('tasks/'+task_id)).session.pending_question!==question) {
        if(Date.now()>=end) throw Error('synthetic peer did not complete the expected turn');
        await tab.waitForTimeout(100);
      }
      await tab.locator('button[data-action="refresh"]').click();
      await tab.locator('#detail-result').filter({hasText:question}).waitFor();
    };
    assert.equal(await send(second),200);
    await updated(second,1);
    assert.equal(await send(page),409);
    await page.locator('#reply-warning:visible').waitFor();
    assert.ok(await page.locator('#reply-submit').isDisabled());
    assert.equal(await page.locator('#reply-input').inputValue(),'旧页草稿');
    assert.deepEqual(dispatches,[0,1]);
    await page.locator('#reply-reuse').click();
    assert.deepEqual(dispatches,[0,1],'rebinding is not a submission');
    assert.equal(await send(page),200);
    await updated(page,2);
    assert.deepEqual(dispatches,[0,1,2]);
    assert.equal((await api('tasks/'+task_id)).session.follow_up_prompt,'旧页草稿');
    console.log('PASS: real two-tab 409, stale draft preserved, explicit reuse, one dispatch per turn (synthetic WS peer)');
    await checkReleaseDialog(page,origin,ws,event,api,node_id);
  } finally {
    ws.close();
    await second.close();
  }
}

async function checkReleaseDialog(page,origin,ws,event,api,node_id) {
  const gate=await api('tasks',{title:'合成宿主关闭',project_id:'demo',requires_approval:true,pinned_node_id:node_id,
    payload:{kind:'agent_dispatch',agent:'codex',session_mode:'herdr_interactive',prompt:'no execution'}});
  const path='tasks/'+gate.task_id;
  await api(path+'/approve',{approved:true});
  const dispatched=await api(path);
  assert.equal(dispatched.state,'dispatched');
  const owner={task_id:gate.task_id,created_at_ms:gate.created_at_ms,
    session_id:dispatched.session.session_id,attempt:{turn_count:0,retry_count:0}};
  ws.send(JSON.stringify({type:'task_state_update',task_id:owner.task_id,attempt:owner.attempt,state:'succeeded',
    exit_code:0,session_id:owner.session_id,summary:'应当保留的结果',ts_ms:Date.now()}));
  await page.goto(origin+'/#task/'+gate.task_id);
  const release=page.locator('button[data-action="release"]:visible');
  await release.click();
  await page.keyboard.press('Escape');
  assert.equal((await api(path)).session.resident_release,undefined);
  await release.click();
  await page.locator('#decision-apply').click();
  await page.locator('#detail-result').filter({hasText:'尚未确认宿主退出'}).waitFor();
  assert.ok(await page.locator('#reply-form').isHidden());
  assert.ok(await release.isHidden());
  const recorded=event('message');
  ws.send(JSON.stringify({type:'resident_host_exited',owner}));
  assert.deepEqual(JSON.parse((await recorded)[0].data),{type:'resident_exit_recorded',owner});
  await page.locator('button[data-action="refresh"]').click();
  await page.locator('#detail-result').filter({hasText:'已确认原驻留宿主退出'}).waitFor();
  assert.equal(await page.locator('#detail-status').textContent(),'成功');
  assert.match(await page.locator('#detail-result').textContent(),/应当保留的结果/);
  console.log('PASS: resident close dialog, ESC, requested vs confirmed original host exit (synthetic WS peer)');
}
