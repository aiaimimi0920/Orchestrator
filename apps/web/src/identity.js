let identitySeq=0;
async function pairEvaluator() {
  const account=state.account,rev=state.rev;
  if(!account?.workspace || state.page!=='settings' || !navigator.clipboard) validation('请在已登录的安全页面操作。');
  if(!await confirmAction('配对本机评测节点','接入码可注册节点，5 分钟内仅用于本机 Orch 配对。') || account!==state.account || rev!==state.rev) return;
  const r=await request('/v1/pairing/codes',{method:'POST',body:{label:'Forge evaluator',ttl_secs:300}});
  if(account!==state.account || rev!==state.rev) return;
  if(!/^orch_pair_[a-f0-9]{24}$/.test(r.pairing_code) || !(r.expires_at_ms>Date.now())) validation('配对回执无效');
  await navigator.clipboard.writeText(account.workspace+'.'+r.pairing_code);
  message('notice','已复制本机接入码 · 5 分钟内有效');
}
function pendingEvaluator() {
  if(state.page!=='settings' || !state.account?.workspace || !location.hash.startsWith('#settings/app.')) return;
  const raw=location.hash.slice(10);
  history.replaceState(null,'','/#settings');
  if(raw.length>6000) return;
  let code;
  try { code=decodeURIComponent(raw); } catch { return; }
  if(code.length>3700 || /[\x00-\x1f\x7f]/.test(code) || code.split('.')[3]!==state.account.workspace) return;
  $('cli-code').value=code;
  $('cli-code').focus();
}
async function authorizeCompute() {
  const code=val('cli-code'),rev=state.rev,account=state.account;
  if(!account?.workspace || state.page!=='settings') return;
  if(code.startsWith('app.')) {
    const m=/^app\.(\d{13})\.([\w-]{43})\.([a-f0-9]{64})\.([a-f0-9-]{36})\.([1-9]|1[0-6])\.(.+)$/.exec(code);
    if(!m || m[3]!==account.workspace || Number(m[1])<=Date.now()) validation('请核对工作区与授权码。');
    if(!await confirmAction('永久授权 Forge 评测',`${account.label} · ${m[2].slice(-8)}\n项目 ${m[4]} · 并发 ${m[5]} · 禁止云主机管理\n允许提交、批准、取消和读取此应用的 task.mjs 任务。会执行代码，退出登录后仍有效，直至撤销。\n${m[6].split(';').join('\n')}`) ||
       rev!==state.rev || account!==state.account || code!==val('cli-code')) return;
    const result=await request('/auth/application/authorize',{method:'POST',body:{code,scope:'application',permanent:true}});
    if(rev!==state.rev) return;
    if(!result.authorized || result.expires!==null) throw Error('授权回执无效');
    $('cli-code').value='';message('notice','已授权 Forge，等待控制器领取');
    return listApplications();
  }
  const evaluation=code.startsWith('eval.'),life=code.startsWith('life.'),renewal=!evaluation&&!life&&code.startsWith('renew.');
  const renewMatch=renewal&&/^renew\.(86400|604800|2592000)\.(\d{13})\.([\w-]{43})$/.exec(code);
  const rememberSecs=renewMatch?Number(renewMatch[1]):0;
  const challenge=evaluation||life?code.slice(5,62):renewMatch?`${renewMatch[2]}.${renewMatch[3]}`:code;
  const pin=life?code.slice(63):null;
  if(life && (code[62]!=='.' || !/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[\w][\w.-]{0,79}$/.test(pin) ||
      /^orch-cloud-antigravity_remote-[a-f0-9]{32}-outside-of-project$/i.test(pin))) validation('请检查云设备编号。');
  if(!evaluation && !account.cloudLaunch) validation('此工作区未启用云端编译。');
  if((renewal&&!renewMatch) || !/^\d{13}\.[\w-]{43}$/.test(challenge) || Number(challenge.slice(0,13))<=Date.now()) validation('请检查授权码或重新生成。');
  const duration=rememberSecs?`最长 ${rememberSecs/86400} 天；短期凭据每小时轮换，网页登录自然到期后仍可计算，主动退出此登录或撤销后失效。`:'最长 1 小时，退出网页即失效。';
  const prompt=`${account.label} · ${account.workspace.slice(0,12)}… · ${challenge.slice(-8)}\n仅确认自己终端生成的码。允许 CLI 查看云端设备、回传产物及日志，分发源码、提交并批准它自己的云端编译任务（可执行代码并产生费用）。${duration}`;
  const direct=$('cli-direct').checked;
  if((life||rememberSecs) && direct) validation('续授权不能附加直连设备权限。');
  const extra=life?`\n另允许热唤醒和休眠此节点，待命可能计费，不含厂商冷启动：\n${pin}`:
    direct?'\n另允许列出直连设备与项目，在已有工作区提交 Cargo 构建，须网页审批。':'';
  const evaluationPrompt=`${account.label} · ${account.workspace.slice(0,12)}… · ${challenge.slice(-8)}\n仅确认自己生成的码。允许控制器查看以下节点，提交、批准、取消并读取自己的 task.mjs 评测任务（会执行代码，可能产生费用）。仅限可信专用工作区，最多 64 个任务，最长 1 小时，退出网页即失效。\n${code.slice(63).split(';').join('\n')}`;
  if(!await confirmAction(evaluation?'授权专用评测': '授权 CLI 计算',evaluation?evaluationPrompt:prompt+extra) || rev!==state.rev || account!==state.account ||
      code!==val('cli-code') || direct!==$('cli-direct').checked) return;
  const r=await (evaluation?request('/auth/evaluation/authorize',{method:'POST',body:{code,scope:'evaluation'}}):
    request('/auth/compute/authorize',{method:'POST',body:{code,scope:'compute',direct,remember_secs:rememberSecs}}));
  if(rev!==state.rev) return;
  if(r?.authorized!==true || !Number.isSafeInteger(r.expires)) throw Error('授权回执无效');
  $('cli-code').value='';$('cli-direct').checked=false;message('notice',`已授权 CLI，等待终端领取 · 到期 ${dateTime(r.expires)}`);
}
async function listApplications() {
  const account=state.account,rev=state.rev;
  const rows=await request('/auth/application/list',{method:'POST',body:{}});
  if(rev!==state.rev || account!==state.account || state.page!=='settings') return;
  const list=$('application-grants');list.replaceChildren();
  if(!rows.length) list.textContent='暂无授权';
  for(const row of rows) {
    const line=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
    line.className='setting-row';label.className='setting-label';
    label.textContent=`${row.project} · ${row.enabled?'长期':'待领取'} · 并发 ${row.limit} · ${row.targets.map(t=>t[0]).join('、')}`;
    label.title=row.targets.map(t=>t.join(' · ')).join('\n');
    button.type='button';button.className='n-button';button.textContent='撤销';
    button.onclick=()=>guarded(button,async()=>{
      // guarded starts a new action revision, distinct from the list request.
      const actionRev=state.rev;
      if(account!==state.account || state.page!=='settings') return;
      if(!await confirmAction('撤销应用授权',label.textContent) || actionRev!==state.rev || account!==state.account) return;
      await request('/auth/application/revoke',{method:'POST',body:{project:row.project,revision:row.revision}});
      if(actionRev===state.rev && account===state.account && state.page==='settings') await listApplications();
    });
    line.append(label,button);list.append(line);
  }
}
const identityBus=typeof BroadcastChannel!=='undefined'?new BroadcastChannel('orch.identity.v1'):null;
async function syncIdentity(startup=false) {
  const seq=++identitySeq;
  try {
    const info=await request('/auth/session',{token:''});
    if(seq!==identitySeq) return;
    // Pre-account disposable preview workers returned their service descriptor
    // on unknown paths. Only recognize this old contract on loopback.
    if(info.mode==='local-admin' || (isLoopback() && info.service==='orchestrator-hub' && info.edition==='cloudflare_edge')) {
      if(!startup) return;
      state.mode='local-admin'; renderRoute();
      const token=authValue();
      if(token) await connect(token,true);
      return;
    }
    if(info.mode!=='naccount' || !info.configured) throw Error('当前地址尚未开通 NAccount 登录。');
    if(info.session && (!/^[0-9a-f]{64}$/.test(info.session.workspace) ||
      !/^[A-Za-z0-9_-]{43}$/.test(info.session.guard))) throw Error('账号会话无效。');
    if(!startup && state.mode==='naccount' && state.account?.guard===info.session?.guard) return;
    const changed=!!state.account && state.account.guard!==info.session?.guard;
    const pending=startup && info.session ? storedSubmission(info.session.workspace) : null;
    state.mode='naccount'; resetSession();
    if(changed) history.replaceState(null,'','/#inbox');
    state.account=info.session; renderRoute();
    if(pending) trackSubmission(pending);
    if(startup && info.session) identityBus?.postMessage('changed');
    if(startup && new URLSearchParams(location.search).has('login')) {
      history.replaceState(null,'','/#inbox');
      message('sync-error','未完成 NAccount 登录，请重试。');
    }
  } catch(e) {
    if(seq!==identitySeq) return;
    state.mode='unavailable'; resetSession();
    text('auth-wait',`无法进入工作区：${e.message} 刷新页面可重试。`);
  }
}
async function signOut() {
  const guard=state.account?.guard, auth=state.auth;
  if(!guard) return;
  const current=()=>state.auth===auth && state.account?.guard===guard;
  try {
    const receipt=await request('/auth/logout',{method:'POST'});
    if(receipt?.signedOut!==true) throw Error('退出回执无效。');
  } catch(e) {
    if(!current()) return;
    if(e.status===403) await syncIdentity();
    if(current()) message('sync-error',`未确认退出：${e.message}`);
    return;
  }
  if(!current()) return;
  ++identitySeq; resetSession(); history.replaceState(null,'','/#inbox'); renderRoute();
  identityBus?.postMessage('changed');
  message('notice','已退出当前工作区。');
}
identityBus?.addEventListener('message',()=>{if(state.mode!=='local-admin') void syncIdentity();});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) {
    if(state.mode==='naccount') void syncIdentity();
    if(connected() && $('auto-refresh').checked) void refreshAll({poll:true});
  }
});
window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
