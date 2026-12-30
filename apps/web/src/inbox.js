const labels = {awaiting_input:'待回复',awaiting_approval:'待审批',failed:'失败',blocked_by_dependencies:'等待依赖',queued:'排队中',
  dispatched:'已下发',running:'运行中',succeeded:'成功',cancelled:'已取消'};
const views={attention:'待处理',input:'待回复',approval:'待审批',failed:'待核查失败',active:'进行中',all:'全部任务'};
const listLabel = f => (f === 'attention' || f === 'all') ? '' : views[f];
const activeStates=['blocked_by_dependencies','queued','dispatched','running'];
const tone = s => ({failed:'danger',awaiting_input:'signal',awaiting_approval:'signal',succeeded:'success',cancelled:'muted'}[s] || 'info');
const endpoint = id => `/v1/tasks/${encodeURIComponent(id)}`;
const taskLink = id => `#task/${encodeURIComponent(id)}`;
let detailId=null;
function clearDetail() {
  detailId=null; state.detail=null; state.opened=null; selectEventTask(null);
  show('detail-body',false); show('detail-empty',true); show('reply-form',false); show('detail-relations',false); show('terminal-wrap',false);
  $('detail-routing').open=false; clearReply();
  text('detail-title',''); text('detail-command',''); text('detail-result',''); text('terminal-screen',''); text('terminal-time','');
  html('detail-meta',''); html('detail-facts',''); html('detail-relations','');
}
function drawRows() {
  const rows = state.rows;
  text('list-title',listLabel(state.filter));
  all('[data-action="filter"]').forEach(el=>{
    const pressed=String(el.dataset.value===state.filter);
    if (el.getAttribute('aria-pressed')!==pressed) el.setAttribute('aria-pressed',pressed);
  });
  const none = state.query ? '没有匹配的任务' : ({attention:'暂时没有待处理任务',input:'没有等待回复的任务',approval:'没有等待审批的任务',failed:'没有失败任务',active:'没有进行中的任务',all:'还没有任务'})[state.filter];
  html('tasks-list',rows.length ? rows.map(t=>`<a class="task-row" href="${esc(taskLink(t.id))}" ${detailId===t.id?'aria-current="true"':''}>
    <span class="spread"><span class="pill ${tone(t.state)}">${esc(labels[t.state]||t.state)}${t.reviewed?' · 已核查':''}</span><small>${esc(dateTime(t.updated))}</small></span>
    <strong>${esc(t.title)}</strong><span class="row-meta">${esc(t.project||'无关联项目')} · ${esc(t.node||'未分配设备')}${t.parent_id?' · 子任务':''}${t.question?' · 提问：'+esc(t.question):''}</span></a>`).join('') :
    `<div class="empty"><strong>${none}</strong></div>`);
}
function switchFilter(filter, keepQuery=true) {
  if (!(filter in views)) return;
  state.filter=filter; state.offset=0;
  if (!keepQuery) { state.query=''; $('task-search').value=''; show('task-search-clear',false); }
  state.rows=[]; clearDetail(); html('tasks-list','<div class="empty">正在读取队列…</div>');
  text('list-title',listLabel(filter)); show('pager',false);
  if (location.hash.startsWith('#task/')) location.hash='inbox'; else renderRoute();
}
async function refreshInbox(current) {
  const seed=state.initialInbox; state.initialInbox=null;
  const result=seed && state.filter==='attention' && !state.query && !state.offset ? seed :
    await request(`/v1/task-inbox?${new URLSearchParams({view:state.filter,q:state.query,offset:state.offset})}`);
  if (!current()) return;
  if (state.offset && !result.tasks.length) { state.offset=0; return refreshInbox(current); }
  const counts=Object.fromEntries(result.counts.map(c=>[c.state,c.n]));
  const summary={input:counts.awaiting_input||0,approval:counts.awaiting_approval||0,failed:counts.failed||0,
    active:activeStates.reduce((n,s)=>n+(counts[s]||0),0)};
  for (const [key,v] of Object.entries(summary)) {
    text(`count-${key}`,String(v));
    const el=$(`count-${key}`); if (el?.dataset) el.dataset.nonzero=v>0?'true':'false';
  }
  const attn=summary.input+summary.approval+summary.failed;
  text('nav-attention-badge',attn>99?'99+':String(attn));
  show('nav-attention-badge',attn>0);
  state.rows=result.tasks;
  // Never replace the task under review simply because a new one arrived.
  const id=state.opened || detailId || state.rows[0]?.id;
  if (id!==detailId) { state.detail=null; show('detail-body',false); show('detail-empty',true); show('reply-form',false); clearReply(); $('detail-routing').open=false; }
  detailId=id; drawRows(); show('pager',!!state.offset||result.more);
  text('page-number',`第 ${1+Math.floor(state.offset/30)} 页`);
  document.querySelector('[data-action="prev"]').disabled=!state.offset;
  document.querySelector('[data-action="next"]').disabled=!result.more;
  if (!id) { selectEventTask(null); return; }
  const eventsPromise = loadEvents(id);
  try {
    const [t, children] = await Promise.all([
      request(endpoint(id)),
      request(`${endpoint(id)}/children`),
    ]);
    if (!current() || detailId!==id) return;
    checkTask(t,id);
    turnTarget(t);
    if (!Array.isArray(children)) validation('子任务列表格式错误，请刷新核对。');
    if (t.state==='failed') {
      const row=state.rows.find(r=>r.id===id && r.state==='failed');
      t.reviewed=row ? !!row.reviewed : (await request(`${endpoint(id)}/review`)).reviewed;
      if (!current() || detailId!==id) return;
    }
    state.detail=t; state.synced=true; drawDetail(t,children);
    await eventsPromise;
  } catch(e) {
    if (current()) {
      if (!state.opened && e.status===404) { detailId=null; selectEventTask(null); }
      state.detail=null; show('detail-body',false); show('detail-empty',true); throw e;
    }
  }
}
const attrPairs = pairs => `<dl>${pairs.map(([k,v])=>`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
function execution(p) {
  if (p.kind==='build_test') return [p.command,...p.args].map(v=>JSON.stringify(v)).join(' ');
  if (p.kind==='agent_dispatch') return `${p.agent}${p.role_template?` [角色: ${p.role_template}]`:''}${p.session_mode==='herdr_interactive'?' [hc 驻留终端]':''}\n${p.prompt}${p.extra_args?.length ? '\n参数：'+JSON.stringify(p.extra_args) : ''}`;
  return `${p.app_id} · ${p.action}\n${JSON.stringify(p.params,null,2)}`;
}
function drawDetail(t, children=[]) {
  show('detail-empty',false); show('detail-body',true);
  text('detail-title',t.req.title); text('detail-status',(labels[t.state]||t.state)+(t.reviewed?' · 已核查':''));
  $('detail-status').className=`pill ${tone(t.state)}`;
  const req=t.req;
  html('detail-facts',attrPairs([['项目',req.project_id||'无关联项目'],['执行设备',t.assigned_node_id||req.pinned_node_id||'尚未分配'],
    ['更新时间',dateTime(t.updated_at_ms)]]));
  const rels=[];
  if(canReturnOutput(t)) rels.push(outputControl(t));
  if (req.parent_task_id) rels.push(`<div>父任务：<a href="${esc(taskLink(req.parent_task_id))}">${esc(req.parent_task_id)}</a></div>`);
  if (children.length) rels.push(`<div>派生子任务（${children.length}）：${children.map(c=>`<a href="${esc(taskLink(c.task_id))}">${esc(c.title||c.task_id)}（${esc(labels[c.state]||c.state)}）</a>`).join(' · ')}</div>`);
  html('detail-relations',rels.join(''));
  show('detail-relations',rels.length>0);
  text('detail-command',execution(req.payload));
  const pendingQ=t.session?.pending_question, release=t.session?.resident_release;
  const releaseNote=release==='host_exited'?'设备已确认原驻留宿主退出。':
    release?'已请求关闭，尚未确认宿主退出。':'';
  text('detail-result',[pendingQ?`提问：${pendingQ}`:(t.summary||''),
    t.exit_code!=null?`退出码 ${t.exit_code}`:'',t.retry_count?`已自动重试 ${t.retry_count} 次`:'',releaseNote].filter(Boolean).join(' · '));
  show('detail-result',!!$('detail-result').textContent);
  const resident=req.payload.session_mode==='herdr_interactive';
  drawReply(t);
  const list=p=>p?.length?p.join('、'):'无';
  const sessDesc=t.session?`${t.session.mode==='herdr_interactive'?'Herdr 驻留终端 (hc)':'无头续接'} · 第 ${1+(t.session.turn_count||0)} 轮${t.session.session_id?' · '+t.session.session_id:''}`:resident?'Herdr 驻留 · 待核验项目终端':'单次执行';
  html('detail-meta',attrPairs([['任务 ID',t.task_id],['会话状态',sessDesc],['工作流',t.workflow_id||'独立任务'],['父任务',req.parent_task_id||'无'],['上游依赖',list(req.depends_on)],
    ['调度策略',req.affinity],['指定设备',req.pinned_node_id||'自动'],['系统 / 标签',`${req.required_os||'不限'} / ${list(req.required_tags)}`],
    ...(req.required_tags?.some(isOutputTag) ? [['回传产物',req.required_tags.some(isBundleTag)?'新建 orch-out/ 全部文件 → orch-out.zip':loomLeaf(req.payload)]] : []),
    ...(resident ? [['项目权限',req.payload.role_template==='implementer'?'可写入项目':'只读']] : []),
    ['同步方式',t.sync_plan?.strategy||'未确定'],['路由评分',t.score_breakdown||'—'],
    ['资源租约',list(req.resource_leases?.map(r=>`${r.provider} (${list(r.scopes)})`))],
    ['环境变量名',list(Object.keys(req.payload.env||{}))],['注入 MCP 地址',isRestrictedNode(req.pinned_node_id)?'不注入':req.payload.inject_mcp_url?'已指定':'自动注入子任务通道'],
    ['超时 / 最大重试',`${req.timeout_secs!=null?req.timeout_secs+' 秒':'默认'} / ${Math.min(req.max_retries||0,5)}`],
    ['断联处理',req.retry_on_disconnect!==false && req.max_retries>0?'按上限重试':'人工核对执行结果'],['创建时间',dateTime(t.created_at_ms)]]));
  drawScreen(t.session);
  const canTerminal=!!t.assigned_node_id && ['dispatched','running','awaiting_input','succeeded','failed'].includes(t.state);
  const canInterrupt=req.payload.kind==='agent_dispatch' && ['dispatched','running'].includes(t.state);
  for (const [action,visible] of Object.entries({approve:t.state==='awaiting_approval',reject:t.state==='awaiting_approval',
    terminal:canTerminal&&!release,interrupt:canInterrupt,
    release:resident&&!release&&t.state==='succeeded'&&/^hc1:[0-9a-f]{32}$/.test(t.session?.session_id||''),
    clone:t.state==='failed',review:t.state==='failed'&&!t.reviewed,reopen:t.state==='failed'&&t.reviewed,
    cancel:t.state==='awaiting_input'||activeStates.includes(t.state),
    'next-task':state.rows.some(r=>r.id!==t.task_id && !r.reviewed && ['awaiting_input','awaiting_approval','failed'].includes(r.state))})) {
    const button=document.querySelector(`[data-action="${action}"]`); button.hidden=!visible; button.dataset.id=t.task_id;
  }
}
function drawScreen(session) {
  show('terminal-wrap',!!session?.last_screen);
  text('terminal-screen',session?.last_screen||'');
  text('terminal-time',session?.last_screen_at_ms?`收到于 ${dateTime(session.last_screen_at_ms)}`:'');
}
function currentTask(id) {
  const {auth,rev}=state;
  return ()=>auth===state.auth && rev===state.rev && state.detail?.task_id===id;
}
function checkTask(record,id) {
  if (record?.task_id!==id) validation('任务回执不匹配，请刷新核对。');
}
async function pullTerminal(id) {
  const current=currentTask(id);
  if (!current()) return;
  const expected=turnTarget(state.detail), previous=state.detail.session?.last_screen_at_ms??0;
  // The Hub acknowledges before the node responds. Never repeat the POST.
  await postTurn(state.detail,{kind:'terminal',lines:80});
  for (const delay of [0,250,500,1000]) {
    if (delay) await new Promise(r=>setTimeout(r,delay));
    if (!current()) return;
    const updated=await request(endpoint(id));
    if (!current()) return;
    checkTask(updated,id);
    if(!sameTurn(expected,turnTarget(updated)) || !sameTurn(expected,turnTarget(state.detail)))
      validation('任务轮次已变化，请刷新核对终端画面。');
    const {last_screen,last_screen_at_ms}=updated.session||{};
    if (typeof last_screen!=='string' || !last_screen.trim() ||
        !Number.isSafeInteger(last_screen_at_ms) || last_screen_at_ms<=previous) continue;
    if (last_screen_at_ms>(state.detail.session?.last_screen_at_ms??0)) {
      state.detail.session={...state.detail.session,last_screen,last_screen_at_ms};
      drawScreen(state.detail.session);
    }
    message('notice','终端画面已更新。');
    return;
  }
  message('notice','已请求终端画面，尚未收到新快照。请稍后刷新。');
}
async function interruptTurn(id) {
  const current=currentTask(id);
  if (!current()) return;
  await postTurn(state.detail,{kind:'interrupt'});
  if (!current()) return;
  message('notice',`已请求打断「${state.detail.req.title}」当前回合，等待设备确认。`);
}
async function submitReply() {
  const t=state.detail, draft=$('reply-input').value, msg=draft.trim();
  if (!t) return;
  if (!msg) validation('请输入回复或补充指令。');
  if (!draftTarget || !sameTarget(draftTarget,turnTarget(t)))
    validation('草稿与当前轮次或提问不匹配，请核对后再发送。');
  const current=currentTask(t.task_id);
  const result=await postTurn(t,{kind:'reply',message:msg});
  if (!current()) return;
  if (result.state==='failed') validation('本轮下发失败，请核对任务详情。');
  if (!['queued','dispatched','running'].includes(result.state)) validation('未确认回复状态，请刷新核对。');
  message('notice',`「${t.req.title}」已收到回复，当前状态：${labels[result.state]}。`);
  if ($('reply-input').value===draft) {
    clearReply();
    if (state.page==='inbox' && !state.opened) location.hash=taskLink(t.task_id);
  }
}
async function markReviewed(id,reviewed) {
  const rev=state.rev;
  if (!state.synced || state.detail?.task_id!==id) validation('请刷新并核对任务。');
  await postTurn(state.detail,{kind:'review',reviewed});
  if (rev!==state.rev || state.detail?.task_id!==id) return;
  message('notice',reviewed?'已移出待处理；失败结果和日志保留在「全部任务」。':'已重新列入待处理。');
  if (!state.opened) location.hash=taskLink(id);
}
async function taskDecision(action,id) {
  const t=state.detail, rev=state.rev;
  if (!t || t.task_id!==id) return;
  if (!state.synced) validation('详情尚未同步，请刷新后再处理。');
  let reason;
  if (action!=='approve') {
    const name=action==='reject'?'拒绝任务':'取消任务';
    const answer=await confirmAction(name,`「${t.req.title}」：${action==='reject'?'将不会执行，依赖此任务的步骤也可能被取消。':'控制面将记录取消并通知设备；这不是进程已终止的确认。'}`,action==='reject');
    if (!answer || rev!==state.rev) return;
    reason=answer.reason;
  }
  const current=currentTask(id);
  const result=await postTurn(t,action==='cancel' ? {kind:'cancel'} :
    {kind:'approve',approved:action==='approve',reason:reason || (action==='approve'?'管理员批准':'管理员拒绝')});
  if (!current()) return;
  if (action==='approve' && result.state==='failed') validation('已批准，但下发失败，请核对任务详情。');
  if ((action==='reject' && result.state!=='cancelled') ||
      (action==='approve' && !['queued','dispatched','running'].includes(result.state)))
    throw Error('审批回执状态不匹配');
  message('notice',`「${t.req.title}」${action==='approve'?'已批准调度':action==='reject'?'已拒绝':'已记录取消'}。`);
  if (state.page==='inbox' && rev===state.rev && !state.opened) location.hash=taskLink(id);
}
