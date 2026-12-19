// An operator command binds to what was displayed, never a new GET immediately
// before posting. A separate endpoint fails closed against older servers.
function turnTarget(t) {
  const turn=t.session ? t.session.turn_count : 0;
  if(!t.task_id || !Object.hasOwn(labels,t.state) ||
      ![t.created_at_ms,t.retry_count,turn].every(n=>Number.isSafeInteger(n) && n>=0))
    validation('没有完整的任务轮次信息，请刷新核对。');
  return {task_id:t.task_id,created_at_ms:t.created_at_ms,state:t.state,
    attempt:{turn_count:turn,retry_count:t.retry_count},assigned_node_id:t.assigned_node_id??null,
    session_id:t.session?.session_id??null,pending_question:t.session?.pending_question??null,
    resident_release:t.session?.resident_release};
}
function sameTurn(a,b) {
  return b?.task_id===a.task_id && b.created_at_ms===a.created_at_ms &&
    b.attempt?.turn_count===a.attempt.turn_count && b.attempt.retry_count===a.attempt.retry_count &&
    b.assigned_node_id===a.assigned_node_id && b.session_id===a.session_id && b.resident_release===a.resident_release;
}
const sameTarget=(a,b)=>sameTurn(a,b) && a.state===b.state && a.pending_question===b.pending_question;

async function postTurn(t,action) {
  if(!state.synced || state.detail?.task_id!==t.task_id) validation('请刷新并核对任务。');
  const current=currentTask(t.task_id), expected=turnTarget(t);
  let receipt;
  try {
    receipt=await request(`${endpoint(t.task_id)}/turn-action`,{method:'POST',body:{expected,action}});
  } catch(e) {
    if(!current()) return;
    if(e.status===409) validation('任务已变化，本次操作未执行。请核对最新状态、轮次和提问。');
    throw e;
  }
  if(!current()) return;
  const target=receipt?.target;
  const kind=action.kind==='approve' && !action.approved ? 'reject' : action.kind;
  if(receipt?.action!==kind || target?.task_id!==t.task_id || target.created_at_ms!==t.created_at_ms)
    validation('任务回执不匹配，请刷新核对。');
  if(kind==='reply') {
    const next={...expected,assigned_node_id:t.assigned_node_id||t.session?.node_id,
      attempt:{turn_count:expected.attempt.turn_count+1,retry_count:0}};
    if(!sameTurn(next,target) || target.pending_question!==null) validation('回复轮次不匹配，请刷新核对。');
  } else if(kind==='approve' || kind==='reject') {
    if(target.attempt?.turn_count!==expected.attempt.turn_count || target.attempt.retry_count!==expected.attempt.retry_count)
      validation('审批轮次不匹配，请刷新核对。');
  } else if(kind==='cancel') {
    if(!sameTurn(expected,target) || target.state!=='cancelled') validation('未确认取消，请刷新核对。');
  } else if(kind==='release') {
    if(!sameTarget({...expected,resident_release:'requested'},target))
      validation('未确认驻留终端关闭请求，请刷新核对。');
  } else if(!sameTarget(expected,target) || (kind==='review' && receipt.reviewed!==action.reviewed)) {
    validation('未确认任务处置状态，请刷新核对。');
  }
  return target;
}

async function releaseResident(id) {
  const t=state.detail, current=currentTask(id);
  if(!current() || !state.synced) validation('请刷新并核对任务。');
  if(!await confirmAction('关闭驻留终端',`「${t.req.title}」：保留成功结果和日志，但无法再续问。离线设备可能延后关闭。确认后请等待原宿主退出回执。`) || !current()) return;
  await postTurn(t,{kind:'release'});
  if(current()) message('notice','已记录关闭请求，等待设备确认原宿主退出。');
}

let draftTarget=null;
function clearReply() {
  draftTarget=null;
  $('reply-input').value='';
  show('reply-warning',false); show('reply-reuse',false);
}
function drawReply(t) {
  const resident=t.req.payload.session_mode==='herdr_interactive';
  const canReply=t.req.payload.kind==='agent_dispatch' && !!(t.assigned_node_id || t.session?.node_id)
    && (!resident || (!t.session?.resident_release && t.state!=='failed' && /^hc1:[0-9a-f]{32}$/.test(t.session?.session_id||'')))
    && ['awaiting_input','succeeded','failed'].includes(t.state);
  const stale=!!draftTarget && !sameTarget(draftTarget,turnTarget(t));
  show('reply-form',canReply||stale);
  show('reply-warning',stale); show('reply-reuse',stale&&canReply);
  show('reply-submit',canReply); $('reply-submit').disabled=stale||!canReply;
  if(stale) text('reply-warning',`任务或提问已变化。保留了第 ${draftTarget.attempt.turn_count+1} 轮的草稿，未自动发送。`+
    (canReply?'请核对后选择沿用，或清空重写。':'当前不可回复，可复制草稿留存。'));
  if (!canReply && !stale) return;
  const waiting=t.state==='awaiting_input';
  text('reply-label',stale?'原草稿':waiting?'AI 正在等待你的回复':'继续追问 / 补充指令');
  text('reply-submit',waiting?'发送回复并继续':'继续追问');
  $('reply-input').placeholder=resident?'仅向核验通过的原驻留终端续发，不会另开会话…':waiting?'直接回答上方问题，原设备将自动续跑…':'复用原设备、工作区与会话继续追问…';
}
$('reply-input').addEventListener('input',()=>{
  const t=state.detail;
  if(!t) return;
  if(!$('reply-input').value) draftTarget=null;
  else draftTarget??=turnTarget(t);
  drawReply(t);
});
$('reply-reuse').addEventListener('click',()=>{
  if(!state.synced || !state.detail || state.busy || $('reply-reuse').hidden) return;
  draftTarget=turnTarget(state.detail);
  drawReply(state.detail);
  $('reply-input').focus();
});
