let identitySeq=0;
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
      message('sync-error','未完成 NAccount 登录。请重新登录；如果仍失败，请核对客户端与回调配置。');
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
  message('notice','已退出此工作区。NAccount 在其他应用的登录不受影响。');
}
identityBus?.addEventListener('message',()=>{if(state.mode!=='local-admin') void syncIdentity();});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) {
    if(state.mode==='naccount') void syncIdentity();
    if(connected() && $('auto-refresh').checked) void refreshAll({poll:true});
  }
});
window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
