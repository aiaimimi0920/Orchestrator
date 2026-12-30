let searchTimer;
$('pool-search').addEventListener('input',renderPool);
$('artifact-filter').addEventListener('submit',e=>{
  e.preventDefault(); state.artifactQuery=val('artifact-search'); state.artifactOffset=0; void refreshAll();
});
$('build-provider').addEventListener('change',()=>{
  $('build-name').value=$('build-env').value=''; syncEnrollmentProvider();
});
$('pool-ssh-target').addEventListener('change',showSshTarget);
$('task-proj').addEventListener('input',changeKind);
$('capacity-scope').addEventListener('change',changeKind);
$('compute-preset').addEventListener('change',applyComputePreset);
$('project-files').addEventListener('change',()=>{
  show('clear-project',!!state.staged || !!$('project-files').files.length);
  text('project-result','');
});
$('task-pinned-node').addEventListener('change',()=>{
  text('capacity-result','');
  const node=state.nodes.find(n=>n.node_id===val('task-pinned-node'));
  if(isRestrictedNode(node?.node_id)) {
    $('task-proj').value=node.workspaces[0]?.project_id||'';
  }
  changeKind();
});
$('pool-enroll').addEventListener('cancel',e=>{
  e.preventDefault();
  if(!state.busy) closeEnrollment();
});
function pageBy(n) {
  state.offset=Math.max(0,state.offset+30*n); clearDetail();
  if (location.hash.startsWith('#task/')) location.hash='inbox'; else renderRoute();
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-action]'); if (!b) return;
  const {action,id,value}=b.dataset;
  if(action.startsWith('pool-')) return poolAction(b);
  switch(action) {
  case 'pick-capacity': void guarded(b,pickCapacity); return;
  case 'stage-project': void guarded(b,()=>trackTransfer(stageProject)); return;
  case 'parallel-project': void guarded(b,()=>trackTransfer(parallelProject)); return;
  case 'clear-project': if(!state.busy) clearProject(); return;
  case 'output-collect': void guarded(b,()=>registerOutput(id)); return;
  case 'output-save': void selectOutput(id); return;
  case 'artifact-save': {
    const record=state.artifacts?.get(id);
    if(state.page==='artifacts' && record?.state==='ready') void selectOutput(id,record);
    return;
  }
  case 'artifact-prev': case 'artifact-next':
    state.artifactOffset=Math.max(0,(state.artifactOffset||0)+(action==='artifact-next'?30:-30)); void refreshAll(); return;
  case 'refresh': void refreshAll(); return;
  case 'toggle-rail': toggleRailCollapsed(); return;
  case 'toggle-theme': chooseTheme(document.documentElement.dataset.neuroMode==='light'?'dark':'light'); return;
  case 'clear-search':
    $('task-search').value=''; show('task-search-clear',false);
    if (state.page==='inbox' && state.query) { state.query=''; switchFilter(state.filter); }
    $('task-search').focus(); return;
  case 'copy-text': {
    const raw=$(value)?.textContent?.trim()||'';
    if (!raw || raw==='—') return;
    if (!navigator.clipboard) { message('notice','剪贴板不可用，请手动复制。','error'); return; }
    navigator.clipboard.writeText(raw).then(()=>{
      b.dataset.copied='true';
      clearTimeout(b._copyTimer);
      b._copyTimer=setTimeout(()=>{ delete b.dataset.copied; },1400);
    },()=>message('notice','未获得剪贴板权限，请手动复制。','error'));
    return;
  }
  case 'filter': switchFilter(value); return;
  case 'next-task': {
    const next=state.rows.find(r=>r.id!==id && !r.reviewed && ['awaiting_input','awaiting_approval','failed'].includes(r.state));
    if (next) location.hash=taskLink(next.id); return;
  }
  case 'prev': case 'next': pageBy(action==='prev'?-1:1); return;
  case 'disconnect':
    if(state.mode==='naccount') { void signOut(); return; }
    resetSession(); location.hash='inbox'; return;
  case 'dismiss': $('decision').close(); return;
  case 'hide-secret':
    clearSecret(value);
    if(value==='pool-pair') text('pool-submit','生成配对码');
    return;
  case 'copy-secret':
    if (!navigator.clipboard) { message('notice','剪贴板不可用，请手动复制。'); return; }
    navigator.clipboard.writeText($(`${value}-secret`).textContent).then(()=>message('notice','已复制到剪贴板。'),
      ()=>message('notice','未获得剪贴板权限，请手动复制。')); return;
  }
  const run={approve:()=>taskDecision(action,id),reject:()=>taskDecision(action,id),cancel:()=>taskDecision(action,id),
    build:()=>buildAction(id,value),'app-list':listApplications,'forge-pair':pairEvaluator,
    terminal:()=>pullTerminal(id),interrupt:()=>interruptTurn(id),release:()=>releaseResident(id),
    'catalog-allow':()=>catalogDecision(action,id,value),'catalog-withdraw':()=>catalogDecision(action,id,value),
    clone:()=>cloneTask(id),review:()=>markReviewed(id,true),reopen:()=>markReviewed(id,false),
    'lookup-submission':lookupSubmission,'forget-submission':forgetSubmission,
    dag:submitDag,pair:()=>issue('pair'),'remove-node':()=>resourceAction(action,id),'revoke-client':()=>revokeClient(id),
    'remove-account':()=>resourceAction(action,id),cooldown:()=>resourceAction(action,id)}[action];
  if (run) void guarded(b,run);
});
document.addEventListener('submit',e=>{
  const form=e.target;
  if(form.id==='naccount-form' && state.mode==='naccount') return;
  e.preventDefault();
  if (form.id==='decision-form') { $('decision').close('apply'); return; }
  if (form.id==='login-form') { const token=val('token'); if (token) void connect(token); return; }
  if (form.id==='build-add') { void submitEnrollment(e.submitter); return; }
  const run={'cli-authorize':authorizeCompute,'task-form':submitTask,'reply-form':submitReply,'account-form':accountSave,'mcp-form':()=>issue('mcp'),
    'build-policy':saveBuildPolicy,'build-running':registerBuild,'build-finish':finishBuild}[form.id];
  if (run) void guarded(e.submitter,run);
});
$('decision').addEventListener('close',()=>{
  const ok=$('decision').returnValue==='apply'; resolveDecision?.(ok?{reason:val('decision-reason')}:null); resolveDecision=null;
  $('decision-reason').value=''; if (actionTrigger?.isConnected) actionTrigger.focus({preventScroll:true});
});
$('task-search').addEventListener('input',()=>{
  show('task-search-clear',$('task-search').value.length>0);
  clearTimeout(searchTimer); searchTimer=setTimeout(()=>{
    if (state.page!=='inbox' || state.query===val('task-search')) return;
    state.query=val('task-search'); switchFilter(state.filter);
  },200);
});
$('task-kind').addEventListener('change',changeKind);
$('task-session-mode').addEventListener('change',changeKind);
bindThemePicker();
$('require-send-approval').addEventListener('change',()=>void guarded($('require-send-approval'),saveSendApproval));
$('auto-refresh').addEventListener('change',toggleAutoRefresh);
window.addEventListener('hashchange',()=>{ if(location.hash==='#main-content') { $('main-content').focus(); return; } renderRoute(true); });
text('hub-label',location.host);
renderRoute(); changeKind(); toggleAutoRefresh();
void syncIdentity(true);
