function rowButton(action,id,value,fallback='') {
  const tpl=$(`action-${action}`)?.content?.firstElementChild;
  if(!tpl) return `<button type="button" data-action="${action}" data-id="${esc(id)}"${value!==undefined?` data-value="${esc(value)}"`:''}>${fallback}</button>`;
  const b=tpl.cloneNode(true); b.dataset.id=id; if(value!==undefined) b.dataset.value=String(value); return b.outerHTML;
}
let loomWorkspace=null;
function renderLoomHost(host) {
  const scope=host.isLocal?'Loom 本机':'下属设备';
  const online=host.online===true?'快照时在线':host.online===false?'快照时离线':'在线未知';
  return `<li><strong>${esc(host.name||host.hostId)}</strong>（${scope} · ${online} · 只读目录）<br>${loomChannels(host)}</li>`;
}
function loomChannels(host) {
  const apps=Array.isArray(host.apps)&&host.apps.length?host.apps.map(a=>
    `${esc(a.displayName||a.appId)}（${a.connected?'已连接':'未连接'}${a.executionState?` · ${esc(a.executionState)}`:''}）`).join('、'):'无';
  const conns=Array.isArray(host.connections)&&host.connections.length?host.connections.map(c=>
    `${esc(c.kind)}${c.state?`（${esc(c.state)}）`:''}`).join('、'):'无';
  return `<small class="n-muted">应用：${apps} · 通道：${conns}</small>`;
}
function catalogAccessControls(catalog) {
  const access=catalog?.catalogAccess;
  if(!access) return '';
  const label={pending:'未授权发布',allowed:'允许发布只读快照',expired:'已到期，需重新登记',withdrawn:'已停用，需重新登记'}[access.state];
  if(!label) return '';
  const button=(action,title)=>rowButton(action,catalog.loomId,catalog.enrollmentGeneration,title);
  return `<p>本机测试目录：${label} · 授权截止 ${esc(dateTime(access.expiresAt))}</p>`+
    (access.state==='pending'?button('catalog-allow','允许本代发布只读目录'):access.state==='allowed'?button('catalog-withdraw','停用并移除快照'):'');
}
async function catalogDecision(action,id,generation) {
  const rev=state.rev,allow=action==='catalog-allow';
  if(!await confirmAction(allow?'允许发布目录':'停用目录',allow?
    `仅允许 ${id} 的本次登记发布已授权共享的只读快照，不允许执行任务。`:
    `移除 ${id} 的目录并拒绝本代后续发布；不会撤销 NAccount 绑定。`) || rev!==state.rev) return;
  await request(`/v1/looms/${encodeURIComponent(id)}/access/${encodeURIComponent(generation)}`,{method:allow?'PUT':'DELETE',body:{}});
}
function renderLoomCatalog(loom,catalog,catalogError) {
  const key=esc(loom?.loomId||'');
  if(catalogError) return `<details data-key="${key}"><summary>只读资源目录</summary><p class="n-muted">只读资源目录读取失败，请刷新重试。</p></details>`;
  if(!catalog || catalog.catalogState!=='valid') return `<details data-key="${key}"><summary>只读资源目录</summary><p class="n-muted">尚未同步只读资源目录（需 Loom 完成后继上行同步）。</p></details>`;
  const hosts=Array.isArray(catalog.hosts)?catalog.hosts:[];
  const rev=catalog.catalogRevision?`修订 #${esc(catalog.catalogRevision)}`:'只读快照';
  return `<details data-key="${key}"><summary>只读资源目录（${rev} · ${hosts.length} 项）</summary>${hosts.length?`<ul>${hosts.map(renderLoomHost).join('')}</ul>`:'<p class="n-muted">目录为空，尚未发现设备。</p>'}</details>`;
}
async function loadLoomCatalogs(current) {
  if(state.mode!=='naccount' || !state.account?.workspace) return null;
  const account=state.account,data=await request('/v1/looms');
  if(!current() || state.account!==account) return null;
  if(!Array.isArray(data?.looms) || data.looms.some(l=>typeof l?.loomId!=='string' || !/^[\w-]{1,128}$/.test(l.loomId)) ||
    new Set(data.looms.map(l=>l.loomId)).size!==data.looms.length) throw Error('Loom 列表响应无效。');
  return Promise.all(data.looms.map(async loom=>{
    try {
      const catalog=await request(`/v1/looms/${encodeURIComponent(loom.loomId)}/resources`);
      if(catalog?.loomId!==loom.loomId || catalog.protocol!=='loom.domain_catalog.v1' ||
        catalog.enrollmentGeneration!==loom.enrollmentGeneration || catalog.bindingVersion!==loom.bindingVersion ||
        !Array.isArray(catalog.hosts) || catalog.hosts.length>128 || !['valid','unavailable'].includes(catalog.catalogState) ||
        catalog.hosts.some(h=>typeof h?.hostId!=='string' || !h.hostId || typeof h.isLocal!=='boolean' ||
          !Array.isArray(h.apps) || h.apps.some(a=>!a) || !Array.isArray(h.connections) || h.connections.some(c=>!c)) ||
        new Set(catalog.hosts.map(h=>h.hostId)).size!==catalog.hosts.length) throw Error('Loom 目录响应无效。');
      return {loom,catalog};
    } catch(e) {
      if(e.status===401 || e.status===403 || e.name==='AbortError') throw e;
      return {loom,catalog:null,error:true};
    }
  }));
}
async function refreshLooms(current) {
  const workspace=state.account?.workspace;
  show('looms-section',state.mode==='naccount' && !!workspace);
  if(state.mode!=='naccount' || !workspace) {loomWorkspace=null;html('looms-list','');return;}
  if(loomWorkspace!==workspace) {loomWorkspace=workspace;html('looms-list','<p class="n-muted">正在读取当前账号的 Loom…</p>');}
  try {
    const catalogs=await loadLoomCatalogs(current);
    if(!current() || !catalogs) return;
    html('looms-list',catalogs.length?catalogs.map(entry=>{
      const {loom}=entry;
      const liveNode=Array.isArray(state.nodes)?state.nodes.find(n=>n.node_id===loom.loomId):null;
      const execReady=!!liveNode || loom.canExecute===true || entry.catalog?.canExecute===true;
      const uplink=liveNode?.online || entry.catalog?.uplinkConnected===true?'上行已连接':'未建立在线连接';
      const exec=execReady?'已授权执行':'未授权执行';
      const badge=liveNode?.online?'<span class="pill success">在线可执行</span>':execReady?'<span class="pill signal">已授权执行</span>':'<span class="pill muted">仅登记</span>';
      return `<article class="resource-row">
      <div class="spread"><strong>${esc(loom.label||loom.loomId)}</strong>${badge}</div>
      <p>${esc(loom.loomId)}</p><p>登记时间：${esc(dateTime(loom.lastEnrolledAt))} · ${uplink} · ${exec}</p>${catalogAccessControls(entry.catalog)}${renderLoomCatalog(loom,entry.catalog,entry.error)}</article>`;
    }).join(''):
      '<div class="empty"><strong>还没有登记的 Loom</strong></div>');
  } catch(e) {
    if(current()) html('looms-list','<p role="alert">Loom 列表读取失败，未能确认当前登记记录。请刷新重试。</p>');
    throw e;
  }
}
function nodeDiskBadge(m) {
  const gib=m?.free_disk_gib;
  if(!Number.isFinite(gib) || gib>=5) return '';
  return gib<1?` <span class="pill danger">磁盘不足 (${esc(gib)} GiB · 暂停工作区派发)</span>`:
    ` <span class="pill signal">磁盘偏低 (${esc(gib)} GiB)</span>`;
}
function nodeTelemetry(m) {
  if(!m) return '';
  const parts=[];
  if(Number.isFinite(m.cpu_usage_pct)) parts.push(`CPU ${Math.round(m.cpu_usage_pct)}%`);
  if(Number.isFinite(m.free_mem_mib)) parts.push(`可用内存 ${m.free_mem_mib>=1024?(m.free_mem_mib/1024).toFixed(1)+' GiB':m.free_mem_mib+' MiB'}`);
  if(Number.isFinite(m.free_disk_gib)) parts.push(`可用磁盘 ${m.free_disk_gib} GiB`);
  return parts.length?' · '+parts.join(' · '):'';
}
async function refreshConnectedApps(current) {
  const workspace=state.account?.workspace;
  if(state.mode!=='naccount' || !workspace) {show('connected-apps-section',false);html('connected-apps-list','');return;}
  try {
    const res=await request('/v1/connected-apps');
    if(!current()) return;
    if(res?.connected!==true || !Array.isArray(res.apps)) {show('connected-apps-section',false);return;}
    show('connected-apps-section',true);
    const boxes=Array.isArray(res.easyemail?.mailboxes)?res.easyemail.mailboxes:[];
    const rows=res.apps.map(app=>{
      const isMail=app.appKey==='easyemail';
      const mailSummary=isMail?(boxes.length?boxes.map(m=>`${esc(m.email)}（${esc(m.sourceKind)}:${esc(m.sourceId)}）`).join('、'):
        res.easyemail?.error?`状态异常：${esc(res.easyemail.error)}`:'暂无已配置邮箱'):'';
      return `<article class="resource-row"><div class="spread"><strong>${esc(app.displayName||app.appKey)}</strong><span class="pill ${app.schedulable?'success':'muted'}">${app.schedulable?'可直接调度':'已登录'}</span></div>
        <p>${esc(app.appKey)}${app.appBaseUrl?` · ${esc(app.appBaseUrl)}`:''}</p>${mailSummary?`<p>${mailSummary}</p>`:''}</article>`;
    });
    html('connected-apps-list',rows.length?rows.join(''):'<div class="empty"><strong>暂无关联应用</strong></div>');
  } catch(e) {
    if(e.status===401 || e.status===403) throw e;
    if(current()) show('connected-apps-section',false);
  }
}
async function refreshResources(current) {
  const tab=state.tab, page=state.page;
  if (page==='compose' || tab==='nodes') {
    let loomError;
    const nodes=await request('/v1/nodes');
    if (!current()) return; state.nodes=nodes;
    if (page!=='compose') {
      await Promise.all([
        refreshLooms(current).catch(e=>{loomError=e;}),
        refreshConnectedApps(current),
      ]);
      if (!current()) return;
    }
    if (page==='compose') {
      const select=$('task-pinned-node'), value=select.value;
      // Never silently re-route a saved draft when a pinned device disappears.
      const options='<option value="">自动选择</option>'+nodes.map(n=>
        `<option value="${esc(n.node_id)}">${esc(n.display_name)} · ${n.online?'在线':'离线'}${Number.isFinite(n.metrics?.free_disk_gib)&&n.metrics.free_disk_gib<1?' · 磁盘不足':''}</option>`).join('')+
        (value && !nodes.some(n=>n.node_id===value)?`<option value="${esc(value)}">${esc(value)} · 未登记</option>`:'');
      html('task-pinned-node',options); select.value=value;
      const cloudApp=$('task-kind')?.value==='app_easyemail';
      const hasOnline=cloudApp || nodes.some(n=>n.online);
      text('dispatch-note',hasOnline?'':'当前无在线设备，立即调度可能失败。');
      show('dispatch-note',!hasOnline);
    } else html('nodes-list',nodes.length?nodes.map(n=>`<article class="resource-row"><div class="spread"><strong>${esc(n.display_name)}</strong><span><span class="pill ${n.online?'success':'muted'}">${n.online?'在线':'离线'}</span>${nodeDiskBadge(n.metrics)}</span></div>
      <p>${esc(n.node_id)} · ${esc(n.os)} · 执行槽位 ${esc(n.metrics?.active_tasks??0)} / ${esc(n.metrics?.max_concurrency??0)}${esc(nodeTelemetry(n.metrics))}</p>
      <details data-key="${esc(n.node_id)}"><summary>工作区与设备管理</summary><p>项目：${esc((n.workspaces||[]).map(w=>w.project_id).join('、')||'无')} · 标签：${esc((n.tags||[]).join('、')||'无')}</p>
      <p>本地 IP：${esc(n.lan?.local_ips?.join('、')||'—')}</p>${Number.isFinite(n.metrics?.free_disk_gib)&&n.metrics.free_disk_gib<5?'<p class="n-muted">磁盘余量偏低；可在设备停机后执行 orch-node --inspect-scratch 与 --quarantine-scratch 安全归档暂存目录。</p>':''}${rowButton('remove-node',n.node_id)}</details></article>`).join('') :
      '<div class="empty"><strong>还没有登记的设备</strong></div>');
    if(loomError) throw loomError;
  } else if(tab==='mcp') {
    try {
      const clients=await loadClients();
      if(!current()) return;
      if(state.visibleClient && !clients.some(c=>c.token_id===state.visibleClient)) clearSecrets();
      state.clients=clients;
      html('mcp-clients',clients.length?clients.map(c=>`<article class="resource-row">
        <div class="spread"><strong>${esc(c.label)}</strong>${rowButton('revoke-client',c.token_id)}</div>
        <p>编号 ${esc(c.token_id)} · 到期 ${esc(dateTime(c.expires_at_ms))}</p>
        <p>${esc(c.scopes.join(' · '))}</p></article>`).join(''):'<p class="n-muted">暂无有效授权。</p>');
    } catch(e) {
      if(current()) {state.clients=null;clearSecrets();html('mcp-clients','<p role="alert">无法核对授权清单，请刷新或检查 Hub 版本。</p>');}
      throw e;
    }
  } else if (tab==='accounts') {
    const data=await request('/v1/accounts'); if (!current()) return; state.accounts=data;
    html('accounts-list',data.length?data.map(a=>`<article class="resource-row"><div class="spread"><strong>${esc(a.label)}</strong>
      <span class="pill ${!a.healthy?'danger':a.cooldown_until_ms>Date.now()?'signal':'success'}">${!a.healthy?'标记为异常':a.cooldown_until_ms>Date.now()?'冷却至 '+esc(dateTime(a.cooldown_until_ms)):'已托管'}</span></div>
      <p>${esc(a.account_id)} · ${esc(a.provider)} · 凭据版本 ${esc(a.credential_revision?.slice(0,8)||'未知')} · 租约配额 ${esc(a.quota_used)} / ${esc(a.quota_limit||'∞')}</p>
      <div class="n-row">${rowButton('cooldown',a.account_id)}${rowButton('remove-account',a.account_id)}</div></article>`).join(''):
      '<div class="empty"><strong>暂无托管账号</strong></div>');
  }
}
const clientScopes=new Set(['nodes_read','tasks_read','tasks_write','tasks_approve','accounts_read','accounts_lease','builds_use','admin']);
const validClient=c=>typeof c?.token_id==='string' && /^mcp_[a-f0-9]{32}$/.test(c.token_id) &&
  Object.keys(c).length===4 && typeof c.label==='string' && c.label.trim() && [...c.label].length<=128 &&
  !/[\p{Cc}]|^\s*subagent:|orch_mcp_/u.test(c.label) && Array.isArray(c.scopes) &&
  c.scopes.length>0 && c.scopes.length<=clientScopes.size && new Set(c.scopes).size===c.scopes.length &&
  c.scopes.every(s=>clientScopes.has(s)) && Number.isSafeInteger(c.expires_at_ms) &&
  c.expires_at_ms>0 && c.expires_at_ms<=8640000000000000;
async function loadClients() {
  const clients=await request('/v1/mcp/tokens');
  if(!Array.isArray(clients) || clients.length>128 || clients.some(c=>!validClient(c)) ||
     new Set(clients.map(c=>c.token_id)).size!==clients.length) validation('外部授权清单无效');
  return clients;
}
async function revokeClient(id) {
  const rev=state.rev,client=state.clients?.find(c=>c.token_id===id);
  if(!client || !validClient(client)) validation('授权清单已变化，未撤销。请刷新后核对。');
  if(!await confirmAction('撤销授权',`撤销「${client.label}」的令牌（编号 ${id}）。后续请求将被拒绝，已开始的任务不会停止。`)
      || state.rev!==rev) return;
  const receipt=await request('/v1/mcp/tokens/'+id,{method:'DELETE'});
  if(state.rev!==rev)return;
  if(receipt?.token_id!==id || typeof receipt.revoked!=='boolean') throw Error('撤销授权回执不匹配');
  if(state.visibleClient===id) clearSecrets();
  message('notice',receipt.revoked?'已撤销此外部客户端的授权。':'该授权已不存在，请核对最新清单。');
}
async function issue(kind) {
  const pair=kind==='pair'||kind==='pool-pair', rev=state.rev, label=val('mcp-label');
  const scopes=pair?[]:all('input[name="scope"]:checked').map(el=>el.value);
  if (!pair && (!label || !scopes.length)) validation('请填写客户端名称，至少选择一项权限。');
  clearSecrets();
  if(!pair && !state.clients) validation('请先刷新并确认 Hub 支持撤销授权。');
  const r=await request(pair?'/v1/pairing/codes':'/v1/mcp/tokens',{method:'POST',body:pair?
    {label:'web-pairing',ttl_secs:3600}:{label,scopes,ttl_secs:Number(val('mcp-ttl'))}});
  if (state.rev!==rev) return;
  const matches=pair ? typeof r?.pairing_code==='string' && /^orch_pair_[a-f0-9]{24}$/.test(r.pairing_code) :
    r?.label===label && typeof r.token_id==='string' && /^mcp_[a-f0-9]{32}$/.test(r.token_id) &&
      typeof r.mcp_token==='string' && /^orch_mcp_client2_[\w-]+\.[\w-]+$/.test(r.mcp_token) &&
      Array.isArray(r.scopes) && r.scopes.length===scopes.length && scopes.every((s,i)=>r.scopes[i]===s);
  if(!matches || !Number.isSafeInteger(r.expires_at_ms) || r.expires_at_ms<=0 || r.expires_at_ms>8640000000000000)
    throw Error('凭据签发回执不完整或权限不匹配');
  if(!pair) state.visibleClient=r.token_id;
  text(`${kind}-secret`,pair?r.pairing_code:r.mcp_token);
  text(`${kind}-expiry`,`${pair?'配对码':label+' · '+r.token_id+' · '+r.scopes.join(' · ')} · 到期 ${dateTime(r.expires_at_ms)}`);
  show(`${kind}-output`,true);
}
const validRevision=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
function observedAccount(rows,id) {
  if(!Array.isArray(rows) || rows.some(row=>typeof row?.account_id!=='string'))
    validation('账号列表无效，未提交。请刷新核对。');
  const found=rows.filter(a=>a.account_id===id);
  if(found.length>1 || found.length && !validRevision(found[0].credential_revision))
    validation('无法确认账号凭据版本，未提交。请检查 Hub 版本并刷新。');
  return found[0];
}
async function editAccount(body) {
  try { return await request('/v1/account-changes',{method:'POST',body}); }
  catch(e) {
    if(e.status===409) validation('账号已被其他操作更改，本次未写入。请核对最新版本后再确认。');
    if(e.status===404 || e.status===405) validation('Hub 不支持安全更新账号，未提交。请先升级 Hub。');
    throw e;
  }
}
async function accountSave() {
  const id=val('acc-id'), secret=val('acc-secret'), provider=val('acc-provider'), rev=state.rev;
  const unchanged=()=>val('acc-id')===id && val('acc-secret')===secret && val('acc-provider')===provider;
  if (!id || !secret) validation('账号 ID 和凭据不能为空。');
  const seen=observedAccount(state.accounts,id);
  const previous=await request('/v1/accounts');
  if (rev!==state.rev) return;
  if(!unchanged()) validation('账号草稿已变更，未提交。请核对后保存。');
  const current=observedAccount(previous,id);
  if(current?.credential_revision!==seen?.credential_revision)
    validation('账号版本已变化，未提交。请核对最新版本后再确认。');
  if(current && current.provider!==provider)
    validation('同 ID 的账号属于其他提供方。请核对提供方或使用新 ID。');
  if(current && !await confirmAction('替换账号凭据',`将替换「${id}」的凭据（${provider}，版本 ${current.credential_revision.slice(0,8)}），恢复健康标记，保留范围、配额和冷却。不会撤销上游的旧凭据。`)) return;
  if (rev!==state.rev) return;
  if(!unchanged()) validation('账号草稿已变更，未提交。请核对后保存。');
  const input={account_id:id,provider,secret_payload:secret};
  const edit=current ? {operation:'rotate',...input,expected_revision:current.credential_revision} :
    {operation:'create',account:{...input,label:id,scopes:['*'],quota_limit:1000,quota_window_secs:86400,priority:10}};
  const saved=await editAccount(edit);
  if(rev!==state.rev) return;
  if(saved?.operation!==edit.operation || saved.account_id!==id || saved.provider!==provider ||
      !validRevision(saved.credential_revision) || saved.credential_revision===current?.credential_revision)
    throw Error('托管账号回执不匹配');
  const changed=!unchanged();
  if(!changed) $('account-form').reset();
  else if(val('acc-secret')===secret) $('acc-secret').value='';
  message('notice',`已托管「${id}」，尚未验证供应商连接。${changed?'已保留后续编辑，请核对凭据。':''}`);
}
async function resourceAction(action,id) {
  const rev=state.rev;
  const node=action==='remove-node', cooldown=action==='cooldown';
  const expected=node?null:observedAccount(state.accounts,id)?.credential_revision;
  if(!node && !expected) validation('未找到当前账号版本，未提交。请刷新核对。');
  const [name,note]=({'remove-node':['移除设备','原凭据将失效，在途任务可能重试或失败。'],
    'remove-account':['移除账号','将删除本地托管记录，不撤销已签发的上游凭据。'],cooldown:['设置手动冷却','接下来两分钟不为此账号分配新租约。']})[action];
  if (!await confirmAction(name,`「${id}」${node?'':'（版本 '+expected.slice(0,8)+'）'}：${note}`) || rev!==state.rev) return;
  const operation=cooldown?'cooldown':'remove';
  const r=node?await request(`/v1/nodes/${encodeURIComponent(id)}`,{method:'DELETE'}):
    await editAccount({operation,account_id:id,expected_revision:expected,...(cooldown?{cooldown_secs:120}:{})});
  if (rev!==state.rev) return;
  if (r?.[node?'node_id':'account_id']!==id || (!node && (r.operation!==operation || r.credential_revision!==expected)) ||
      (action==='cooldown' ? !Number.isSafeInteger(r.cooldown_until_ms) || r.cooldown_until_ms<=0 : typeof r.removed!=='boolean'))
    throw Error('资源操作回执不完整或不匹配');
  if (action!=='cooldown' && !r.removed) validation('记录不存在，未发生移除。');
  message('notice',`「${id}」${action==='cooldown'?'已进入手动冷却':'已移除'}。`);
}
