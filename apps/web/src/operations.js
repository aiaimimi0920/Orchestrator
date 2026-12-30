const agents={agent_codex:'codex',agent_claude:'claude_code',agent_gemini:'gemini_cli'};
const isSshNode=id=>/^orch-ssh-[a-f0-9]{32}$/.test(id);
const isRestrictedNode=id=>isSshNode(id)||/^orch-(cloud|loom)-/.test(id);
async function composeRestricted(node) {
  const rev=state.rev;
  if(state.pendingSubmission) { location.hash='compose'; return; }
  if(['task-title','task-cmd','task-args','task-prompt','task-action','task-proj','task-pinned-node'].some(val) &&
    !await confirmAction('替换未提交草稿',`在「${node.display_name}」新建任务？`)) return;
  if(rev!==state.rev) return;
  resetComposer();
  ensureChoice('task-pinned-node',node.node_id); $('task-pinned-node').value=node.node_id;
  $('task-proj').value=node.workspaces[0].project_id; $('task-affinity').value='pin_local_only';
  $('task-kind').value='build_test';
  $('allow-wake').checked=state.builds?.control?.some(c=>c.id===node.node_id && c.mode==='standby')||false;
  $('task-form').querySelector('details').open=true; changeKind(); location.hash='compose';
}
const kindOf = p => p.kind==='build_test'?'build_test':p.kind==='app_action'?`app_${p.app_id}`:
  Object.keys(agents).find(k=>agents[k]===p.agent)||'agent_original';
function changeKind() {
  const k=$('task-kind').value;
  show('capacity-fields',k==='build_test');
  const target=val('task-pinned-node');
  syncLoomOutput();
  show('cloud-project',!!state.account?.cloudLaunch && k==='build_test' && val('task-proj')==='build' && val('compute-preset')!=='python' &&
    val('capacity-scope')!=='local' && (target.startsWith('orch-cloud-') || (!target && val('capacity-scope')==='cloud')));
  $('auto-pick').disabled=!!val('task-pinned-node');
  if($('auto-pick').disabled) $('auto-pick').checked=false;
  $('max-cents').disabled=k!=='build_test';
  const resident=k.startsWith('agent_') && $('task-session-mode').value==='herdr_interactive';
  show('resident-note',resident);
  const approval=$('task-approval');
  const ssh=isRestrictedNode(val('task-pinned-node'));
  if((resident||ssh) && !approval.disabled) approval.dataset.beforeResident=String(approval.checked);
  if(!resident && !ssh && approval.disabled) approval.checked=approval.dataset.beforeResident==='true';
  approval.disabled=resident||ssh;
  if(ssh) approval.checked=true;
  if(resident) {
    $('task-approval').checked=true;
    $('task-form').querySelector('details').open=true;
  }
  for (const [wrap,id,yes] of [['command-fields','task-cmd',k==='build_test'],['agent-fields','task-prompt',k.startsWith('agent_')],
    ['app-fields','task-action',k.startsWith('app_')]]) { show(wrap,yes); $(id).required=yes; }
  if (k==='app_easyemail') show('dispatch-note',false);
}
function resetComposer() {
  state.staged=null; text('project-result',''); show('clear-project',false);
  text('capacity-result','');
  state.clone=null; $('task-form').reset();
  $('task-approval').disabled=false;
  $('task-kind').querySelector('[data-extra]')?.remove(); $('task-form').querySelector('details').open=false;
  for (const id of ['clone-parent','clone-deps','clone-retries']) show(id,false);
  show('clone-note',false); text('clone-note',''); changeKind();
}
function cloneTask(id) {
  const t=state.detail;
  if (!t || id!==t.task_id || t.state!=='failed') return;
  if ($('task-title').value || val('task-cmd') || val('task-prompt') || val('task-action')) {
    const current=currentTask(id);
    return confirmAction('替换未提交草稿',`用「${t.req.title}」的配置替换当前草稿？`).then(a=>{ if(a && current()) fillClone(t); });
  }
  fillClone(t);
}
function fillClone(t) {
  resetComposer(); const r=structuredClone(t.req); state.clone=r;
  if(r.payload.kind==='build_test') {
    $('loom-output').checked=!!r.required_tags?.some(tag=>isOutputTag(tag)&&!isBundleTag(tag));
    $('loom-bundle').checked=!!r.required_tags?.some(isBundleTag);
    r.required_tags=(r.required_tags||[]).filter(tag=>!isOutputTag(tag));
    restoreCapacity(r.required_tags);
  }
  $('task-title').value=`${r.title}（副本）`; $('task-proj').value=r.project_id||'';
  $('task-affinity').value=r.affinity; $('task-approval').checked=r.requires_approval;
  ensureChoice('task-pinned-node',r.pinned_node_id); $('task-pinned-node').value=r.pinned_node_id||'';
  const p=r.payload, k=kindOf(p); ensureChoice('task-kind',k); $('task-kind').value=k;
  $('task-cmd').value=p.command||''; $('task-args').value=(p.args||[]).join('\n');
  $('task-prompt').value=p.prompt||''; $('task-role-template').value=p.role_template||'';
  $('task-session-mode').value=p.session_mode||'headless_resume';
  $('task-action').value=p.action||'';
  $('task-app-params').value=p.params && Object.keys(p.params).length ? JSON.stringify(p.params) : '';
  changeKind();
  const notes=[`副本源：${t.task_id}`];
  if (r.parent_task_id) notes.push(`原父任务：${r.parent_task_id}`);
  if (r.depends_on?.length) notes.push(`原上游：${r.depends_on.join('、')}`);
  if (r.max_retries>0) notes.push(`原重试上限：${Math.min(r.max_retries,5)} 次`);
  text('clone-note',notes.join(' · '));
  for(const [key,visible,keep] of [['parent',!!r.parent_task_id,false],['deps',!!r.depends_on?.length,true],['retries',r.max_retries>0,true]]) {
    show('clone-'+key,visible); $('keep-'+key).checked=visible&&keep;
  }
  show('clone-note',true); location.hash='compose';
}
function ensureChoice(id,value) {
  if (!value || Array.from($(id).options).some(o=>o.value===value)) return;
  const option=new Option(value,value); option.dataset.extra='true'; $(id).add(option);
}
function composeRequest() {
  const k=$('task-kind').value, original=state.clone;
  const old=original?.payload;
  let payload = old && kindOf(old)===k ? structuredClone(old) : null;
  if (k==='build_test') {
    const raw=$('task-args').value;
    payload={kind:k,env:payload?.env||{},command:val('task-cmd'),
      args:payload && raw===payload.args.join('\n') ? payload.args : raw===''?[]:raw.split('\n')};
  } else if (k.startsWith('agent_')) {
    const role=val('task-role-template');
    payload={...(payload||{kind:'agent_dispatch',agent:agents[k],extra_args:[],inject_mcp_url:null}),
      prompt:val('task-prompt'),session_mode:val('task-session-mode')||'headless_resume',...(role?{role_template:role}:{})};
    if (!role) delete payload.role_template;
  } else {
    const rawParams=val('task-app-params');
    let parsedParams=payload?.params||{};
    if (rawParams) {
      try {
        const v=JSON.parse(rawParams);
        if (!v || typeof v!=='object' || Array.isArray(v)) throw Error();
        parsedParams=v;
      } catch { validation('应用参数必须是有效的 JSON 对象。'); }
    } else if (!old || kindOf(old)!==k) parsedParams={};
    payload={...(payload||{kind:'app_action',app_id:k.slice(4),params:{}}),action:val('task-action'),params:parsedParams};
  }
  if (!val('task-title') || !(payload.command || payload.prompt || payload.action)) validation('请填写任务标题与执行内容。');
  const retry=original?.max_retries>0 && $('keep-retries').checked;
  if(isRestrictedNode(val('task-pinned-node'))) {
    const node=state.nodes.find(n=>n.node_id===val('task-pinned-node'));
    const herdr=k==='agent_codex' && payload.session_mode==='herdr_interactive' && node?.node_id.startsWith('orch-loom-') &&
      node.tags?.includes('loom-managed-v1') && node.tags.includes('herdr:v1:agent:codex:'+val('task-proj'));
    if((k!=='build_test' && !herdr)||retry||original?.resource_leases?.length||Object.keys(payload.env||{}).length)
      validation('请选择运行命令或已授权的 Loom 驻留终端，不支持重试、租约或额外环境变量。');
    if(!node?.workspaces.some(w=>w.project_id===val('task-proj'))) validation('请选择已配对的设备及对应项目。');
  }
  const resident=payload.session_mode==='herdr_interactive';
  if(resident) {
    if(!val('task-proj')) validation('请填写已启用驻留终端的项目 ID。');
    const writable=payload.role_template==='implementer' && val('task-pinned-node').startsWith('orch-loom-') &&
      state.nodes.some(n=>n.node_id===val('task-pinned-node') && n.tags?.includes('herdr:write:v1:agent:codex:'+val('task-proj')));
    if(payload.agent!=='codex' || (!writable && !['reviewer','investigator',''].includes(payload.role_template||''))) validation('驻留模式只读；开发任务需指定 Loom 受管设备上已授权写入的项目。');
    if(retry || payload.extra_args?.length || original?.resource_leases?.length) validation('驻留模式不支持重试、额外参数或租约，请取消继承或新建任务。');
  }
  let capacity=k==='build_test'?capacityTags():null;
  const scope=val('capacity-scope'),pin=val('task-pinned-node');
  if(capacity?.some(isOutputTag)) validation('请使用「回传新产物」选项。');
  if(k==='build_test' && $('loom-bundle').checked) {
    if($('loom-output').checked) validation('单文件和 ZIP 回传只能选择一项。');
    if(!supportsLoomOutput(pin,'loom-bundle-v1')) validation('请选择支持 ZIP 回传的 Loom 受管设备。');
    capacity=[...(capacity||[]),'loom-bundle-v1'];
  } else if(k==='build_test' && $('loom-output').checked) {
    if(!supportsLoomOutput(pin) || !loomLeaf(payload)) validation('请选择支持回传的 Loom 受管设备，并以 -o 和新文件名结束编译参数。');
    capacity=[...(capacity||[]),'loom-output-v1'];
  }
  if(k==='build_test' && ['local','cloud'].includes(scope) && (!pin || pin.startsWith('orch-cloud-')!==(scope==='cloud')))
    validation('请先按资源选机或指定范围内的设备。');
  return {...(original || {timeout_secs:600}),...(capacity?{required_tags:capacity}:{}),title:val('task-title'),project_id:val('task-proj')||null,
    parent_task_id:original && $('keep-parent').checked ? original.parent_task_id : null,
    depends_on:original && $('keep-deps').checked ? original.depends_on : [],
    max_retries:retry?original.max_retries:0,retry_on_disconnect:retry && original.retry_on_disconnect!==false,
    affinity:val('task-affinity'),pinned_node_id:val('task-pinned-node')||null,requires_approval:resident||!!$('task-approval').checked,payload};
}
function composerStamp() {
  return JSON.stringify(Array.from($('task-form').elements,el=>[el.value,el.checked]));
}
const validId=id=>typeof id==='string' && id.trim().length>0;
const validSubmission=t=>validId(t?.task_id) && typeof t.state==='string' && Object.hasOwn(labels,t.state);
const submissionStore='orch.pending.v1';
function storedSubmission(workspace) {
  try {
    const saved=JSON.parse(sessionStorage.getItem(submissionStore));
    if(saved?.workspace===workspace && typeof saved.key==='string' && /^[a-f0-9]{32}$/.test(saved.key)
        && (saved.kind===undefined || saved.kind==='workflow'))
      return {key:saved.key,kind:saved.kind};
  } catch { /* Never replay from storage. An unavailable marker requires manual reconciliation. */ }
  return null;
}
function trackSubmission(pending) {
  state.pendingSubmission=pending;
  const restored=pending && !pending.draft;
  let durable=true;
  try {
    if(pending) sessionStorage.setItem(submissionStore,JSON.stringify({workspace:state.account?.workspace||'local-admin',key:pending.key,kind:pending.kind}));
    else sessionStorage.removeItem(submissionStore);
  } catch { durable=false; }
  show('pending-submission',!!pending);
  const subject=pending?.kind==='workflow'?'工作流':'任务';
  text('pending-description',pending?`上次${subject}提交尚未确认。${restored?'刷新后仅保留编号。':'内容不变时再次创建将沿用原编号。'}${durable?'':'当前浏览器无法持久保存编号，请勿刷新。'}`:'');
  if(restored) message('notice',`上次${subject}提交尚未确认，请到「新建任务」核对原提交。`,'error');
}
async function forgetSubmission() {
  const pending=state.pendingSubmission;
  if(!pending || !await confirmAction('停止跟踪','这不会取消原任务。原任务可能已执行，重新创建可能重复执行。确定放弃原提交编号？')) return;
  if(pending===state.pendingSubmission) trackSubmission(null);
}
async function lookupSubmission() {
  const pending=state.pendingSubmission;
  if(pending) await sendSubmission(pending,null,false);
}
async function submitTask() {
  if(!state.pendingSubmission && val('task-kind')==='build_test') {
    if(!val('task-title') || !val('task-cmd')) validation('请填写任务标题与执行内容。');
    const staged=state.staged;
    if($('project-files').files?.length) validation('请先分发所选工程，或清除目录选择。');
    if(val('parallel-packages')) validation('请使用并行工作流，或清空并行包名。');
    if(staged && (val('task-pinned-node')!==staged.node_id || val('task-proj')!=='build')) validation('工程与目标设备不匹配，请重新分发或清除工程。');
    const wait=$('wait-capacity').checked;
    if(staged || wait || $('auto-pick').checked || $('allow-wake').checked || $('cost-first').checked || val('max-cents')) {
      const target=await pickCapacity(true,wait);
      if(!target) return;
      if(staged && (target.node_id!==staged.node_id || target.session!==staged.session)) validation('设备环境已变化，请重新分发工程。');
    }
  }
  await startSubmission(composeRequest());
}
async function startSubmission(input,kind) {
  const signature=JSON.stringify(input), previous=state.pendingSubmission;
  if(previous && (previous.kind!==kind || previous.signature!==signature))
    validation('上次提交尚未确认。请先核对原提交，当前草稿未发送。');
  const pending=previous||{key:Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join(''),
    kind,signature,draft:composerStamp(),source:state.clone,title:input.title};
  trackSubmission(pending);
  await sendSubmission(pending,input,!previous);
}
async function sendSubmission(pending,input,first) {
  const auth=state.auth, rev=state.rev, key=pending.key;
  const current=()=>auth===state.auth && pending===state.pendingSubmission;
  const kind=pending.kind||'task';
  let receipt;
  try {
    receipt=await request(`/v1/${kind}-submissions`,{method:'POST',body:input?{action:'submit',key,[kind]:input}:{action:'lookup',key}});
  } catch(e) {
    if(!current()) return;
    if(!input && e.status===404) validation('暂未查到原提交，请稍后再核对。原请求仍可能在途。');
    if(e.status===409) validation('原编号已关联其他内容，请核对原提交。当前草稿未发送。');
    if(first && [400,413,415,422].includes(e.status)) { trackSubmission(null); validation(`提交被拒绝：${e.message}`); }
    throw e;
  }
  if(!current()) return;
  if(receipt?.key!==key || typeof receipt.created!=='boolean' || (!input && receipt.created))
    throw Error('提交编号或回执状态不匹配');
  if(kind==='workflow') return finishDag(receipt,rev,pending);
  const t=receipt?.task;
  if(!validSubmission(t) || !validId(t.req?.title) || (pending.title && pending.title!==t.req.title))
    throw Error('任务提交回执不完整或不匹配');
  const changed=pending.source!==state.clone || pending.draft!==composerStamp();
  trackSubmission(null);
  const failed=['failed','cancelled'].includes(t.state);
  message('notice',`${receipt.created?'已创建':'已核对原任务'}「${t.req.title}」${t.task_id}，当前状态：${labels[t.state]}。${changed && pending.draft?'已保留后续编辑的草稿。':''}`,failed?'error':'');
  if (changed && pending.draft) return;
  if (!changed) resetComposer();
  if (rev===state.rev) { state.filter=t.state==='awaiting_approval'?'approval':'all'; state.offset=0; state.query=''; $('task-search').value=''; location.hash=taskLink(t.task_id); }
}
async function submitDag() {
  const project_id=val('task-proj')||null, rev=state.rev;
  if(state.pendingSubmission && (state.pendingSubmission.kind!=='workflow' || !state.pendingSubmission.signature))
    validation('请先核对原提交，当前工作流未发送。');
  if (!await confirmAction('创建两步工作流',`先在${project_id||'临时工作区'}执行 rustc --version，再审批 cargo --version。`)) return;
  if (rev!==state.rev) return;
  const steps=['rustc','cargo'].map((cmd,i)=>({step_key:cmd,after_steps:i?['rustc']:[],task:{
    title:`工具链检查 · ${cmd}`,project_id,requires_approval:!!i,max_retries:0,retry_on_disconnect:false,payload:{kind:'build_test',command:cmd,args:['--version'],env:{}}}}));
  await startSubmission({workflow_name:'工具链检查',steps},'workflow');
}
function finishDag({workflow:r,created},rev,pending) {
  if(r?.step_task_ids?.pkg1 || pending.signature && JSON.parse(pending.signature).steps?.[0]?.step_key==='pkg1')
    return finishParallel(r,created,rev,pending);
  const ids=['rustc','cargo'].map(k=>r?.step_task_ids?.[k]);
  if (!validId(r?.workflow_id) || r.workflow_name!=='工具链检查' || !ids.every(validId) || ids[0]===ids[1] ||
      Object.keys(r.step_task_ids).length!==2 || !Array.isArray(r.tasks) || r.tasks.length!==2 ||
      !r.tasks.every((t,i)=>validSubmission(t) && t.task_id===ids[i] && t.workflow_id===r.workflow_id &&
        t.req?.payload?.command===(i?'cargo':'rustc') && Array.isArray(t.req.depends_on) && t.req.depends_on.length===i) ||
      r.tasks[1].req.depends_on[0]!==ids[0]) throw Error('工作流回执不完整或不匹配');
  trackSubmission(null);
  const failed=r.tasks.some(t=>['failed','cancelled'].includes(t.state));
  message('notice',`${created?'已创建工作流':'已核对原工作流'} ${r.workflow_id}，共 2 步。${failed?'已有步骤失败或取消，请核对后再操作。':''}`,failed?'error':'');
  if(pending.draft && pending.draft!==composerStamp()) return;
  if (rev===state.rev) { state.filter='all'; state.offset=0; state.query=''; $('task-search').value=''; location.hash=taskLink(r.step_task_ids.rustc); }
}
