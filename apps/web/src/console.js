const $ = id => document.getElementById(id);
const all = selector => Array.from(document.querySelectorAll(selector));
const text = (id, value) => { const el = $(id); if (el.textContent !== value) el.textContent = value; };
const show = (id, visible) => { $(id).hidden = !visible; };
const val = id => $(id).value.trim();
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function html(id, content) {
  const el = $(id);
  if (el._markup !== content) {
    const openKeys = el.querySelectorAll ? new Set(Array.from(el.querySelectorAll('details[data-key][open]'), d => d.dataset.key)) : null;
    el.innerHTML = content; el._markup = content;
    if (openKeys?.size) el.querySelectorAll('details[data-key]').forEach(d => { if (openKeys.has(d.dataset.key)) d.open = true; });
  }
}
const dateTime = ms => ms ? new Date(ms).toLocaleString('zh-CN', { hour12:false }) : '—';
const authStore = 'orch_admin_token';
const state = { token:'', mode:'checking', account:null, auth:0, rev:0, page:'', tab:'nodes', filter:'attention', query:'', offset:0,
  rows:[], detail:null, opened:null, nodes:[], accounts:[], clone:null, busy:false, synced:false };
let timer, refreshSeq = 0, activeRefresh = null, actionTrigger, resolveDecision;
const connected=()=>!!(state.account || state.token);
function message(id, value = '', tone = '') {
  text(id,value); $(id).dataset.tone = tone; show(id,!!value);
}
function authValue(value) {
  try {
    if (value === undefined) return sessionStorage.getItem(authStore);
    if (value) sessionStorage.setItem(authStore,value); else sessionStorage.removeItem(authStore);
  } catch { /* Storage can be disabled. Keep the live session in memory. */ }
}
// Browsers canonicalize IPv4 and bracket IPv6 in location.hostname.
const isLoopback=()=>['localhost','[::1]'].includes(location.hostname) || /^127(?:\.\d{1,3}){3}$/.test(location.hostname);
async function responseText(resp,limit) {
  if(!resp.body) return '';
  const reader=resp.body.getReader(), decoder=new TextDecoder('utf-8',{fatal:true});
  let size=0, raw='';
  try {
    if(Number(resp.headers.get('Content-Length'))>limit) throw Error('控制面响应过大。');
    while(true) {
      const {done,value}=await reader.read();
      if(done) return raw+decoder.decode();
      size+=value.byteLength;
      if(size>limit) throw Error('控制面响应过大。');
      raw+=decoder.decode(value,{stream:true});
    }
  } catch(error) {
    // Do not wait for a misbehaving peer to finish an oversized response.
    void reader.cancel().catch(()=>{ /* preserve the original read failure */ });
    throw error;
  } finally { reader.releaseLock(); }
}
async function request(path, {method='GET', body, token=state.token, signal, onHeaders} = {}) {
  if(location.protocol!=='https:' && !(location.protocol==='http:' && isLoopback()))
    throw Error('远程控制面必须使用 HTTPS，请从可信入口重新打开。');
  const deadline=AbortSignal.timeout(15000);
  // A foreground action must never inherit an interrupted page refresh.
  const callerSignal=signal || (method==='GET' && !state.busy ? state.refreshAbort?.signal : null);
  const resp = await fetch(path, {method, cache:'no-store', mode:'same-origin', redirect:'error',
    signal:callerSignal?AbortSignal.any([callerSignal,deadline]):deadline,
    headers:{ ...(state.account ? {'X-Orch-Session':state.account.guard} : token && state.mode==='local-admin' ? {Authorization:`Bearer ${token}`} : {}),
      ...(body !== undefined ? {'Content-Type':'application/json'} : {}) },
    ...(body !== undefined ? {body:JSON.stringify(body)} : {}) });
  if (!resp.ok) {
    let reason='';
    try {
      const info=JSON.parse(await responseText(resp,16*1024));
      if(typeof info?.error==='string') reason=info.error.slice(0,350);
    } catch { /* Preserve the HTTP status, not a proxy page or parser excerpt. */ }
    const error = Error(`HTTP ${resp.status}${reason ? ` · ${reason}` : ''}`);
    error.status = resp.status; throw error;
  }
  onHeaders?.(resp.headers);
  const raw=await responseText(resp,32*1024*1024);
  try { return JSON.parse(raw); }
  catch { throw Error('控制面未返回有效的 JSON 回执。'); }
}
function clearSecret(kind) {
  text(`${kind}-secret`,''); text(`${kind}-expiry`,''); show(`${kind}-output`,false);
}
function clearSecrets() {
  state.visibleClient=null;
  for (const kind of ['pair','pool-pair','loom-pair','mcp']) clearSecret(kind);
}
function resetSession() {
  trackSubmission(null);
  state.refreshAbort?.abort(); state.refreshAbort=null;
  state.auth++; state.rev++; refreshSeq++; state.token=''; state.account=null; state.busy=false; state.synced=false;
  state.initialInbox=null;
  state.outputs=null;
  $('cli-code').value=''; $('cli-direct').checked=false;
  state.rows=[]; state.nodes=[]; state.accounts=[]; state.clients=null; state.filter='attention'; state.query=''; state.offset=0;
  state.page=''; $('task-search').value=''; $('token').value=''; authValue(''); clearSecrets();
  clearDetail(); resetComposer(); $('account-form').reset(); $('mcp-form').reset();
  state.builds=null; state.buildJob=null; state.buildConfig=null;
  state.pool=null; $('pool-search').value='';
  state.artifacts=null; state.artifactOffset=0; state.artifactQuery=''; $('artifact-search').value='';
  html('artifact-history',''); html('artifact-live',''); $('artifact-pager').hidden=true;
  if($('pool-enroll').open) closeEnrollment();
  for(const id of ['build-jobs','build-inspector','build-config']) $(id).hidden=true;
  html('pool-states',''); html('pool-types','');
  for(const id of ['build-add','build-policy','build-running','build-finish']) $(id)?.reset?.();
  for(const id of ['build-resources','build-jobs','build-details','build-selected','bp-clients']) html(id,'');
  $('require-send-approval').checked=false;
  for (const id of ['nodes-list','looms-list','connected-apps-list','accounts-list','mcp-clients','tasks-list','detail-facts','detail-meta','detail-relations']) html(id,'');
  for (const id of ['count-input','count-approval','count-failed','count-active']) text(id,'—');
  $('task-pinned-node').replaceChildren(new Option('自动选择',''));
  delete $('task-pinned-node')._markup;
  if ($('decision').open) $('decision').close();
  message('sync-error'); message('notice');
  renderRoute();
}
async function connect(token, automatic = false) {
  if(state.mode!=='local-admin') return;
  const auth = ++state.auth;
  try {
    message('sync-error'); text('connection-state','正在验证…');
    // Login is proven by a protected read, not by the public health endpoint.
    const first=await request('/v1/task-inbox?view=attention',{token});
    if (auth !== state.auth) return;
    state.initialInbox=first; state.token=token; authValue(token); $('token').value=''; state.page='';
    trackSubmission(automatic?storedSubmission('local-admin'):null);
    renderRoute();
  } catch (e) {
    if (auth !== state.auth) return;
    resetSession();
    message('sync-error', e.status === 401 ? '认证失败：请输入当前 Hub 的 Admin Token。' :
      `未能连接控制面：${e.message}。请检查服务后重试。`);
    if (!automatic) $('token').focus();
  }
}
function failed(e, id='sync-error') {
  if (e.status === 401 || e.status === 403) {
    resetSession(); message('sync-error','会话已失效，请重新连接控制面。');
  } else message(id,`读取失败，显示的内容可能已过期：${e.message}`);
}
function routeInfo() {
  const [root, param] = location.hash.slice(1).split('/');
  if(root==='resources' && param==='builds') return {root:'pool',param:''};
  return { root:['compose','pool','artifacts','resources','settings','task'].includes(root) ? root : 'inbox',
    param: (()=>{ try { return decodeURIComponent(param || ''); } catch { return ''; } })() };
}
const pageTitles={inbox:'任务收件箱',compose:'新建任务',pool:'计算单元池',artifacts:'产物中心',resources:'资源与接入',settings:'设置'};
function avatarInitial(label,authed) {
  if (!authed || !label) return 'O';
  const clean=String(label).trim();
  return clean ? [...clean][0].toUpperCase() : 'O';
}
function syncSettingPills() {
  const appr=!!$('require-send-approval')?.checked;
  text('send-approval-state',appr?'需人工审批':'默认自动发送');
  const ap=$('send-approval-pill'); if (ap?.dataset) ap.dataset.tone=appr?'warn':'ok';
  const auto=$('auto-refresh')?.checked!==false;
  text('auto-refresh-state',auto?'5s 轮询':'已暂停');
  const rp=$('auto-refresh-pill'); if (rp?.dataset) rp.dataset.tone=auto?'ok':'';
}
function renderRoute(focus = false) {
  const {root,param} = routeInfo();
  const authed = connected();
  const page = !authed ? 'login' : root === 'task' ? 'inbox' : root;
  if(page!=='inbox') state.initialInbox=null;
  if(page==='pool' && location.hash==='#resources/builds') history.replaceState(history.state,'','#pool');
  const tab = page==='resources' && ['nodes','accounts','mcp'].includes(param) ? param : 'nodes';
  if(page!=='pool' && $('pool-enroll').open) closeEnrollment();
  if(page!=='pool' && $('price-dialog').open) $('price-dialog').close();
  if(state.buildConfig && page!=='pool') {
    state.buildConfig=null; show('build-config',false); html('bp-clients','');
  }
  state.refreshAbort?.abort(); state.refreshAbort=null;
  state.rev++; state.synced=false;
  if (state.page !== page || state.tab !== tab) { clearSecrets(); state.clients=null; $('acc-secret').value=''; }
  if ($('decision').open) $('decision').close();
  message('sync-error'); state.page=page; state.tab=tab;
  const id = page === 'inbox' && root === 'task' ? param : null;
  if (id !== state.opened || page !== 'inbox') clearDetail();
  state.opened=id;
  document.documentElement.dataset.authState = authed ? 'ready' : 'gate';
  show('workspace-rail', authed);
  show('workspace-bar', authed);
  all('[data-page]').forEach(el => { el.hidden = el.dataset.page !== page; });
  all('[data-nav]').forEach(el => el.setAttribute('aria-current',el.dataset.nav === (page==='login'?'inbox':page) ? 'page':'false'));
  all('[data-resource-tab]').forEach(el => el.setAttribute('aria-current',page==='resources' && el.dataset.resourceTab === tab?'page':'false'));
  all('[data-resource]').filter(el=>el.tagName==='SECTION').forEach(el=>{ el.hidden=el.dataset.resource!==tab; });
  $('workbench').classList.toggle('opened',!!id);
  $('page-inbox').classList.toggle('drilldown',!!id);
  text('topbar-title',pageTitles[page]||'Orchestrator');
  show('topbar-resource-tabs',authed && page==='resources');
  show('pool-states',page==='pool'); show('pool-search',page==='pool');
  show('hub-label',authed && page!=='resources' && page!=='pool');
  show('topbar-compose-cta',authed && page==='inbox');
  document.querySelector('[data-action="refresh"]').hidden=!authed;
  const current=state.account?.label || (state.token?'单机管理员':'未登录');
  const initial=avatarInitial(current,authed);
  text('connection-state',current); $('session-dot').classList.toggle('success',authed);
  text('rail-avatar-char',initial); text('settings-avatar-char',initial);
  text('session-label',state.account?`NAccount · ${current}`:current);
  text('settings-session-sub',state.account?`工作区 ${state.account.workspace.slice(0,12)}… · ${location.host||''}`:(location.host||''));
  show('account-portal-link',authed && state.mode==='naccount');
  text('settings-auth-mode',state.account?'NAccount OAuth':'单机 Admin Token');
  text('settings-proto-pill',location.protocol==='https:'?'HTTPS':'回环开发');
  show('settings-apps-row',authed && state.mode==='naccount' && !!state.account?.workspace);
  show('settings-workspace-row',!!state.account?.workspace);
  show('cli-authorize',authed && state.mode==='naccount' && !!state.account?.workspace);
  if(page!=='settings' || !authed) { $('cli-code').value=''; $('cli-direct').checked=false; text('application-grants',''); }
  text('settings-workspace-id',state.account?.workspace||'—');
  if (page==='settings' && authed && location.hash.startsWith('#settings/app.')) pendingEvaluator();
  document.querySelector('[data-action="disconnect"]').hidden=!authed;
  const localLogin = !authed && state.mode === 'local-admin';
  const naccountLogin = !authed && state.mode === 'naccount';
  show('login-card', localLogin); show('login-form', localLogin);
  show('naccount-landing', naccountLogin); show('naccount-form', naccountLogin);
  show('auth-wait', !authed && !localLogin && !naccountLogin);
  const base=location.origin+(state.account?`/w/${state.account.workspace}`:'');
  text('settings-hub-url',base);
  text('settings-mcp-url',`${base}/mcp`);
  text('pair-command',`orch-node --hub ${base} --pair-code <配对码> --projects-root <项目目录>`);
  text('mcp-url',`${base}/mcp`);
  show('pager',false);
  syncSettingPills();
  if (!authed) { text('nav-attention-badge',''); show('nav-attention-badge',false); }
  if (focus) {
    const heading = page === 'login'
      ? document.querySelector(naccountLogin ? '#naccount-form h1' : localLogin ? '#login-card h1' : '#auth-wait')
      : id && matchMedia('(max-width:54rem)').matches ? document.querySelector('.back-list') : document.querySelector(`#page-${page} h1`);
    heading?.focus({preventScroll:true});
  }
  if (authed) void refreshAll();
}
async function refreshAll({ poll = false } = {}) {
  const active = document.activeElement;
  const drafting = active?.id === 'reply-input' && val('reply-input').length > 0;
  const interacting = !!active?.closest?.('#nodes-list button, #looms-list button');
  if (!connected() || (poll && (state.busy || drafting || interacting || activeRefresh === state.rev || $('decision').open || $('pool-enroll').open || document.hidden))) return;
  const rev=state.rev, seq=++refreshSeq, page=state.page;
  const current=()=>state.rev===rev && seq===refreshSeq;
  if (!poll) state.refreshAbort?.abort();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.refreshAbort = ctrl;
  activeRefresh=rev;
  const refreshBtn = document.querySelector?.('[data-action="refresh"]');
  if (refreshBtn && !poll) refreshBtn.dataset.busy = 'true';
  try {
    if (page==='inbox') await refreshInbox(current);
    else if (page==='pool') await refreshBuilds(current);
    else if (page==='artifacts') await refreshArtifacts(current);
    else if (page==='resources' || page==='compose') await refreshResources(current);
    else if (page==='settings') await refreshSettings(current);
    if (current()) { state.synced=true; message('sync-error'); return true; }
  } catch (e) { if (current() && e?.name !== 'AbortError') { state.synced=false; failed(e); } }
  finally {
    if (state.refreshAbort === ctrl) state.refreshAbort = null;
    if (seq===refreshSeq) {
      activeRefresh=null;
      if (refreshBtn) delete refreshBtn.dataset.busy;
    }
  }
}
function toggleAutoRefresh() {
  clearInterval(timer);
  if ($('auto-refresh').checked) timer=setInterval(()=>void refreshAll({poll:true}),5000);
  syncSettingPills();
}
async function refreshSettings(current) {
  const appsTask = state.mode === 'naccount' && state.account?.workspace
    ? request('/v1/connected-apps').catch(e => { if (e.status === 401 || e.status === 403) throw e; return null; })
    : Promise.resolve(null);
  const [s, appsRes] = await Promise.all([request('/v1/settings'), appsTask]);
  if (!current()) return;
  if (typeof s?.require_send_approval==='boolean') {
    $('require-send-approval').checked=s.require_send_approval;
    syncSettingPills();
  }
  if (state.mode === 'naccount' && state.account?.workspace) {
    const ap = $('settings-apps-pill');
    if (appsRes?.connected === true && Array.isArray(appsRes.apps)) {
      const list = appsRes.apps;
      const boxes = Array.isArray(appsRes.easyemail?.mailboxes) ? appsRes.easyemail.mailboxes.length : 0;
      text('settings-apps-state', list.length ? `${list.length} 项已连通` : '未发现应用');
      if (ap?.dataset) ap.dataset.tone = list.length ? 'ok' : '';
      text('settings-apps-summary', list.map(a => (a.displayName || a.appKey) + (a.appKey === 'easyemail' && boxes ? ` (${boxes} 邮箱)` : '')).join(' · '));
    } else {
      text('settings-apps-state', '未关联');
      if (ap?.dataset) ap.dataset.tone = '';
      text('settings-apps-summary', '');
    }
  }
}
async function saveSendApproval() {
  const want=$('require-send-approval').checked;
  try {
    const saved=await request('/v1/settings',{method:'PUT',body:{require_send_approval:want}});
    $('require-send-approval').checked=!!saved?.require_send_approval;
    syncSettingPills();
    message('notice',saved?.require_send_approval?'已开启发送前审批。':'已设为默认自动发送。');
  } catch (e) {
    $('require-send-approval').checked=!want;
    syncSettingPills();
    throw e;
  }
}
function confirmAction(title,prompt,reason=false) {
  actionTrigger=document.activeElement;
  text('decision-title',title); text('decision-prompt',prompt); text('decision-apply',title);
  show('reason-wrap',reason); $('decision-reason').value='';
  $('decision').returnValue=''; $('decision').showModal();
  return new Promise(resolve=>{ resolveDecision=resolve; });
}
async function guarded(trigger, fn) {
  if (state.busy || !connected()) return;
  const auth=state.auth;
  const notice=()=>$('pool-enroll').open?'pool-enroll-error':$('price-dialog').open?'price-error':'notice';
  state.busy=true; state.rev++; trigger?.setAttribute('aria-busy','true'); message(notice());
  try { await fn(); }
  catch(e) {
    if (state.auth===auth) {
      if ([401,403].includes(e.status)) failed(e);
      else {
        const unknown=!e.local && (!e.status || e.status>=500 || [408,422].includes(e.status));
        message(notice(),`${e.message}${unknown ? '。未确认是否写入，请先刷新核对，不要重复提交。' : ''}`,'error');
      }
    }
  } finally {
    trigger?.removeAttribute('aria-busy');
    if (state.auth===auth) { state.busy=false; void refreshAll(); }
  }
}
function validation(reason) { const e=Error(reason); e.local=true; throw e; }
