const poolVendors={
  codex_cloud:['OpenAI','Codex Cloud'],antigravity_remote:['Google','Antigravity'],
  muse_vm:['Meta','Muse Secure VM'],loom:['Loom','同账号设备集群'],local:['自由设备',''],
};
const poolStates={all:'全部',ready:'可用',busy:'占用',pending:'待验证',readonly:'只读',error:'异常',off:'停用'};
const poolTypes={all:'全部',cloud:'云端环境',loom:'Loom',local:'自由设备'};
const poolView=()=>state.pool??={status:'all',type:'all',history:null,closed:new Set(),details:new Set()};
const poolProbeOnly=r=>r.probe_only || (r.provider==='antigravity_remote' && r.environment==='outside-of-project');
const poolMark={
  codex_cloud:`<g fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round">${Array.from({length:6},(_,i)=>
    `<path transform="rotate(${i*60} 12 12)" d="M9 13.73V6.8l5.8-3.35a5.4 5.4 0 0 1 7.05 7.76"/>`).join('')}</g>`,
  antigravity_remote:'<path fill="#4285f4" d="M22 12.25q0-1-.2-2H12v4h5.65a5 5 0 0 1-2.1 3.1v2.7h3.4Q22 17.4 22 12.25"/><path fill="#34a853" d="M12 22q4.25 0 6.95-1.95l-3.4-2.7A6 6 0 0 1 6.4 14H3v2.65A10 10 0 0 0 12 22"/><path fill="#fbbc05" d="M6.4 14a6 6 0 0 1 0-4H3a10 10 0 0 0 0 6.65z"/><path fill="#ea4335" d="M3 10h3.4a6 6 0 0 1 9.75-2.3l3-3A10 10 0 0 0 3 7.35z"/>',
  muse_vm:'<path fill="none" stroke="#1683fa" stroke-width="2.6" d="M12 11C9 6.6 8 6 6.8 6 3.5 6 1.6 12.1 1.6 15.1c0 3.4 3.7 4.4 5.8 1.9L14 7.7C18 2.4 22.4 10 22.4 15c0 3.8-4 4.6-6.1 2.1Z"/>',
  loom:'<g fill="none" stroke="var(--n-signal)" stroke-width="2" stroke-linejoin="round"><path d="M8 8h8v6H8zM12 14v3M5 17h14M5 17v3M19 17v3M12 17v3M12 4v4"/><path d="M8 3h8"/></g>',
  local:'<path fill="none" stroke="currentColor" stroke-width="1.7" d="M2 4h20v13H2zM12 17v3M7 20h10"/>',
};
function providerLabel(key) {
  const [name,product]=poolVendors[key];
  const badge=key==='local'?'':`<span class="pool-product">${product}</span>`;
  return `<svg aria-hidden="true" viewBox="0 0 24 24">${poolMark[key]}</svg><strong>${name}</strong>${badge}`;
}
function cloudUnit(r) {
  const hw=r.platform,probe=poolProbeOnly(r);
  const status=r.current_job?'busy':['expired','probe_failed'].includes(r.authentication)?'error':
    !r.connected?'pending':probe||!r.accepting_requests?'off':r.busy?'busy':'ready';
  return {raw:r,key:'cloud:'+r.id,provider:r.provider,type:'cloud',name:r.name,env:r.environment,status,
    verified:r.connected,health:r.authentication==='expired'?'验证过期':buildAuth[r.authentication],
    capacity:hw?[hw.cpu?hw.cpu+' 核':'—',hw.memory_mib?Number((hw.memory_mib/1024).toFixed(1))+' GiB':'—'].join(' / '):'—',
    usage:probe?'仅探测':'人工交接',system:[hw?.os,hw?.arch,hw?.toolchain&&'Rust '+hw.toolchain].filter(Boolean).join(' · ')};
}
function localUnit(n) {
  const m=n.metrics,projects=(n.workspaces||[]).map(w=>w.project_id);
  const lowDisk=Number.isFinite(m?.free_disk_gib)&&m.free_disk_gib<1;
  const status=!n.online||lowDisk?'error':!projects.length||!m?.max_concurrency||!Number.isFinite(m.active_tasks)?'pending':
    m.active_tasks>=m.max_concurrency?'busy':'ready';
  return {raw:n,key:'node:'+n.node_id,provider:'local',type:'local',name:n.display_name||n.node_id,env:n.node_id,status,
    verified:n.online,health:!n.online?'离线':lowDisk?'磁盘不足':!projects.length?'无工作区':'在线',
    capacity: m?.max_concurrency?`${m.active_tasks??'—'}/${m.max_concurrency} 槽占用`:'—',
    usage:isSshNode(n.node_id)?'ssh配对':'orch配对',system:[n.os,...projects,...(n.tags||[])].join(' · ')};
}
function loomSource(entry) {
  const {catalog,loom,error}=entry,access=catalog?.catalogAccess;
  const expired=access && (!Number.isSafeInteger(access.expiresAt) || access.expiresAt<=Date.now());
  const status=error?'读取失败':expired?'授权已到期':
    ({pending:'待授权',withdrawn:'已停用',expired:'授权已到期'})[access?.state];
  const valid=!status && (!access || access.state==='allowed') && catalog?.catalogState==='valid';
  const hosts=valid?catalog.hosts:[];
  return {loom,hosts,catalog:expired?null:catalog,error,info:status || (valid?'':'待同步')};
}
function loomChild(host,target,resource) {
  const otter=host.apps.find(a=>a.appId==='otter');
  const available=target?.available===true && host.online===true && host.enabled===true;
  const busy=resource?.busy || (!host.isLocal && otter?.connected && ['running','busy'].includes(otter.executionState));
  const status=host.enabled===false?'off':host.online===false?'error':busy?'busy':!available||!resource?'pending':
    cloudUnit(resource).status;
  const health=host.enabled===false?'未启用':host.online===false?'离线':!target?'待同步':
    !available&&!busy?'通道未就绪':status==='error'?'探测失效':'在线';
  return {status,health,verified:available||!!(busy && host.online),target,resource,usage:'人工交接',
    capacity:resource?.platform?cloudUnit(resource).capacity:host.kind||'—'};
}
function deviceUnits(nodes,sources) {
  const cloud=new Map((state.builds?.cloud_nodes||[]).map(c=>[c.node_id,c]));
  const targets=new Map((state.builds?.loom_targets||[]).map(t=>[`${t.loom_id}:${t.host_id}`,t]));
  const builds=new Map((state.builds?.resources||[]).filter(r=>r.provider==='loom').map(r=>[r.id,r]));
  const direct=new Set(nodes.map(n=>n.node_id)),registered=new Map(sources.map(s=>[s.loom.loomId,s.loom]));
  const executors=new Map(nodes.filter(n=>n.node_id.startsWith('orch-loom-')).map(n=>[n.node_id,n]));
  const units=nodes.filter(n=>!executors.has(n.node_id)).map(n=>{
    const u=localUnit(n),loom=registered.get(n.node_id),c=cloud.get(n.node_id);
    if(c && Object.hasOwn(buildProviders,c.provider)) {
      const live=c.joined===true && ['ready','busy'].includes(c.status) && n.online && n.workspaces?.length;
      const control=state.builds?.control?.find(row=>row.id===n.node_id);
      const phase=control?.intent==='sleep'?'正在休眠':control?.intent==='wake'?'正在唤醒':
        !n.online && (control?.recovering?'等待恢复':({standby:'休眠',reauth:'需重新授权',reclaimed:'环境已回收',active:'等待回连'})[control?.mode]);
      return {...u,type:'cloud',direct:true,control,provider:c.provider,env:c.environment,usage:'orch 直连',
        name:u.name===n.node_id?`${poolVendors[c.provider][1]} · ${n.node_id.split('-')[3].slice(0,6)}`:u.name,
        verified:!!live&&!phase,status:phase?control.intent||control.recovering?'pending':control.mode==='standby'?'off':'error':live?c.status:c.status==='pending'?'pending':'error',
        health:phase || (live?'在线':c.status==='low_disk'?'磁盘不足':c.status==='pending'?'工作区未就绪':'离线')};
    }
    return loom?{...u,loom,provider:'loom',type:'loom',usage:'Loom 直连',env:`${loom.label||loom.loomId} · 主机`,system:u.system+' · '+n.node_id}:u;
  });
  for(const {loom,hosts,catalog} of sources) for(const host of hosts) {
    const t=targets.get(`${loom.loomId}:${host.hostId}`);
    const target=t && t.enrollment_generation===loom.enrollmentGeneration && t.binding_version===loom.bindingVersion &&
      t.catalog_revision===catalog.catalogRevision && Number.isSafeInteger(t.expires_at) && t.expires_at>Date.now()?t:null;
    if(host.isLocal && direct.has(loom.loomId)) {
      if(!target) continue;
      const index=units.findIndex(u=>u.raw.node_id===loom.loomId);
      if(index>=0) units.splice(index,1);
    }
    const executor=executors.get(target?.node_id);
    if(executor) {
      const enabled=target.available && target.compute_until>Date.now() && host.enabled && host.online;
      units.push({...localUnit(executor),key:`loom:${loom.loomId}:${host.hostId}`,loom,provider:'loom',type:'loom',
        name:host.name||host.hostId,env:`${loom.label||loom.loomId} · ${host.isLocal?'主机':'下属设备'}`,
        usage:host.isLocal?'Loom 计算':executor.tags?.includes('loom-managed-v1') && executor.tags.includes('loom-otter-v1')?'Otter 计算':'手工配对',
        ...(!enabled?{verified:false,status:'off',health:target.available?'目录已过期':'通道未就绪',capacity:'—'}:{})});
      continue;
    }
    const info=host.isLocal&&!target?{status:'readonly',health:host.enabled===false?'快照已停用':host.online===true?'快照时在线':host.online===false?'快照时离线':'在线未知',
      capacity:host.kind||'—',usage:'Loom 目录'}:loomChild(host,target,builds.get(target?.id));
    units.push({key:`loom:${loom.loomId}:${host.hostId}`,provider:'loom',type:'loom',raw:host,loom,catalog,
      name:host.name||host.hostId,env:`${loom.label||loom.loomId} · ${host.isLocal?'主机':'下属设备'}`,
      ...info,system:[loom.loomId,host.hostId,...host.apps.map(a=>a.displayName||a.appId)].join(' · ')});
  }
  return units.filter(u=>!u.raw.node_id?.startsWith('orch-cloud-') || u.direct);
}
function loomPoolRow(u) {
  const r=u.resource,button=(op,label)=>buildButton(u.target.id,op,label);
  const pair=u.target?.compute_until>Date.now() && u.target.node_id && u.verified && u.target.available && u.status!=='busy' && !r?.current_job && !r?.queued;
  const action=pair?button(u.raw.isLocal?'pair_loom':'otter_compute','接入计算'):r?.current_job?buildButton(r.current_job,'inspect','继续处理'):
    u.target?.available && u.verified && u.status!=='busy' && !r?.queued?button('probe_loom','编译探测'):'';
  const controls=!r?'':`<p>${esc(r.policy?.project||'未授权项目')} · ${esc(r.id)}</p><div class="n-row">
    ${!r.current_job&&!r.queued&&u.target.available?button('configure',r.policy?'修改项目授权':'项目授权'):''}
    ${r.enabled?button('disable','停用'):r.connected&&r.policy&&u.target.available?button('enable','启用'):''}</div>`;
  return poolUnitRow(u,action,`<p>${esc(u.loom.loomId)} · ${esc(u.raw.hostId)} · ${esc(dateTime(u.catalog.publishedAtMs))}</p>
    ${loomChannels(u.raw)}${pair&&!u.raw.isLocal?button('pair_loom','手工配对（仅命令）'):''}${pair?button('probe_loom','人工编译探测'):''}${controls}`);
}
function loomPoolHint(type,looms,sources,devices) {
  if(type!=='loom' && type!=='all') return '';
  if(looms?.error || sources.some(s=>s.error)) return 'Loom 目录读取失败，请刷新重试';
  if(type!=='loom' || devices.some(u=>u.type==='loom')) return '';
  if(!looms) return '请在 NAccount 工作区接入 Loom';
  if(!sources.length) return '当前账号尚未登记 Loom';
  return sources.find(s=>s.info)?.info || '暂无 Loom 设备';
}
function localPoolRow(u) {
  const n=u.raw;
  const enabled=u.direct && state.mode==='naccount' && state.account?.cloudLaunch;
  const control=(value,label)=>`<button type="button" class="n-button n-compact" data-action="pool-power" data-id="${esc(n.node_id)}" data-value="${value}">${label}</button>`;
  let reconnect='',power='';
  const restore=`<button type="button" class="n-button n-compact" data-action="pool-recover" data-id="${esc(n.node_id)}">${u.control?.recovering?'继续恢复':'恢复设备'}</button>`;
  if(enabled && !n.online && u.control?.recovering) power=restore;
  if(enabled && !u.control?.intent && !u.control?.recovering) {
    if(u.control?.mode==='active' && u.status==='ready' && !n.metrics.active_tasks) power=control('sleep','休眠');
    if(!n.online && (u.control?.mode==='standby' || (u.control?.resumable && ['offline','reauth'].includes(u.control.mode)))) power=control('wake','唤醒');
    if(!power && !n.online && ['offline','reauth','reclaimed'].includes(u.control?.mode)) power=restore;
  }
  if(enabled && !n.online && !u.control?.intent && !u.control?.recovering && !['standby','active'].includes(u.control?.mode) && poolView().details.has(u.key)) {
    reconnect=`<button type="button" class="n-button n-compact" data-action="pool-rejoin" data-id="${esc(n.node_id)}">复制重连命令</button>`;
    if(n.node_id.startsWith('orch-cloud-codex_cloud-'))
      reconnect+=`<button type="button" class="n-button n-compact" data-action="pool-codex-resume" data-id="${esc(n.node_id)}">复制 Codex 原会话指令</button>`;
    if(power && power!==restore) reconnect+=restore;
    reconnect+=`<div class="n-row">标记为 ${control('reclaimed','环境已回收')}${control('reauth','需重新授权')}${control('offline','离线')}</div>`;
  }
  return poolUnitRow(u,power||'<a class="n-button n-compact" href="#resources/nodes">设备管理</a>',
    `<p>${esc(n.node_id)} · ${esc(n.os)}${esc(nodeTelemetry(n.metrics))}</p>
    <p>工作区：${esc((n.workspaces||[]).map(w=>w.project_id).join('、')||'无')} · 标签：${esc((n.tags||[]).join('、')||'无')}</p>${reconnect}
    ${enabled && u.control?cloudDetails(u.control):''}
    ${u.status!=='ready' && !(enabled && u.control?.mode==='standby')?'':isRestrictedNode(n.node_id)?`<button type="button" class="n-button n-compact" data-action="pool-compose" data-id="${esc(n.node_id)}">新建任务 →</button>`:'<a href="#compose">新建任务 →</a>'}`);
}
function poolUnitRow(u,action,details) {
  const open=poolView().details.has(u.key),tone=u.status==='error'?'bad':u.verified?'ok':'idle';
  return `<article class="pool-unit"><div class="pool-line">
    <button type="button" class="pool-label" data-action="pool-detail" data-id="${esc(u.key)}" aria-expanded="${open}">
      <span class="pool-branch" aria-hidden="true"></span><span class="pool-name"><strong title="${esc(u.name)}">${esc(u.name)}</strong><small title="${esc(u.env)}">${esc(u.env)}</small></span></button>
    <div class="pool-health"><span class="pool-status ${tone}">${esc(u.health||'未验证')}</span>${u.status==='error'?'':`<span class="pool-availability ${u.status}">${poolStates[u.status]}</span>`}</div>
    <span class="pool-spec" title="${esc(u.system)}">${esc(u.capacity)}</span><span class="pool-mode">${u.usage}</span>
    <div class="pool-actions">${action}<button type="button" class="n-button n-compact" data-action="pool-detail" data-id="${esc(u.key)}" aria-expanded="${open}">${open?'收起':'详情'}</button></div>
    </div><div class="pool-detail" ${open?'':'hidden'}>${details}</div></article>`;
}
function poolGroup(provider,units) {
  const [name]=poolVendors[provider],open=!poolView().closed.has(provider);
  const total=units.length,verified=units.filter(u=>u.verified).length,ready=units.filter(u=>u.status==='ready').length;
  const local=provider==='local',loom=provider==='loom',tone=verified?'ok':units.some(u=>u.status==='error')?'bad':'idle';
  const bars=Array.from({length:8},(_,i)=>`<i class="${total && i<Math.ceil(8*verified/total)?'filled':''}"></i>`).join('');
  const queued=units.reduce((sum,u)=>sum+((u.resource||u.raw).queued||0),0);
  const profile=!total && cloudProfile(provider);
  const direct=Array.isArray(state.builds.cloud_nodes);
  const health=profile?(direct?'未接入':'未导入'):loom?`${total} 台 · ${verified} 在线`:`${verified}/${total} ${local||direct?'在线':'已验证'}`;
  const history=!local && ((!loom && state.builds.resources.some(r=>r.provider===provider)) || state.builds.jobs.some(j=>j.provider===provider));
  const methods=new Set(units.map(u=>u.usage));
  const mode=local?(methods.size>1?'orch / ssh':units[0]?.usage||'—'):loom?'同账号':'云端环境';
  return `<div class="pool-group"><div class="pool-line pool-parent">
    <button type="button" class="pool-label" data-action="pool-group" data-id="${provider}" ${total?`aria-expanded="${open}"`:'disabled'}>
      <i class="pool-chevron" aria-hidden="true"></i>${providerLabel(provider)}</button>
    <div class="pool-health"><span class="pool-status ${tone}">${health}</span>${profile?`<span class="n-muted">${cloudSource(profile)}</span>`:loom?'':`<span aria-hidden="true" class="pool-meter">${bars}</span>`}</div>
    <span class="pool-spec">${profile?'—':`${ready}/${total} 可用`}</span><span class="pool-mode">${mode}</span>
    <div class="pool-actions">${queued?`<span>排队 ${esc(queued)}</span>`:''}${!history?'':
      `<button type="button" class="n-button n-compact" data-action="pool-history" data-id="${provider}" aria-controls="build-jobs" aria-expanded="${poolView().history===provider}" aria-label="查看 ${name} 记录">记录</button>`}
      ${profile&&!direct?`<button type="button" class="n-button n-compact" data-action="pool-import" data-id="${provider}" data-value="${profile.key}" title="${esc(profile.name+' · '+profile.environment)}" aria-label="一键导入 ${name} 配置">一键导入</button>`:''}
      ${profile&&direct?`<button type="button" class="n-button n-compact" data-action="pool-connect" data-id="${provider}" aria-haspopup="dialog" aria-label="自动配置 ${name} 设备直连">${state.account?.cloudLaunch?'自动配置':'设备直连'}</button>`:''}
      <button type="button" class="n-button n-compact" data-action="pool-add" data-id="${provider}" aria-haspopup="dialog" aria-label="为 ${name} 添加单元">＋ 单元</button></div>
    </div><div ${open?'':'hidden'}>${units.map(u=>u.type==='cloud'&&!u.direct?buildRow(u.raw):u.catalog?loomPoolRow(u):localPoolRow(u)).join('')}</div></div>`;
}
function poolFilter(labels,action,selected,units) {
  return Object.entries(labels).map(([key,label])=>{
    const count=units?.filter(u=>key==='all'||u.status===key).length;
    return `<button type="button" data-action="${action}" data-value="${key}" aria-pressed="${selected===key}">${label}${units?`<span>${count}</span>`:''}</button>`;
  }).join('');
}
function renderPool() {
  if(!state.builds) return;
  const view=poolView(),q=val('pool-search').toLowerCase(),{resources,nodes,jobs,looms}=state.builds;
  const sources=Array.isArray(looms)?looms.map(loomSource):[],devices=deviceUnits(nodes,sources);
  const hint=loomPoolHint(view.type,looms,sources,devices);
  const direct=Array.isArray(state.builds.cloud_nodes);
  const units=[...resources.filter(r=>!direct && r.provider!=='loom').map(cloudUnit),...devices].filter(u=>
    (view.type==='all'||view.type===u.type) &&
    [...poolVendors[u.provider],u.name,u.env,u.system,u.capacity,u.usage].join(' ').toLowerCase().includes(q));
  const visible=units.filter(u=>view.status==='all'||u.status===view.status);
  const includeLocal=view.status==='all' && ['all','local'].includes(view.type) &&
    !devices.some(u=>u.type==='local') && poolVendors.local.join(' ').toLowerCase().includes(q);
  const loomHistory=view.status==='all' && ['all','loom'].includes(view.type) && !q && jobs.some(j=>j.provider==='loom');
  const offerImport=k=>view.status==='all' && ['all','cloud'].includes(view.type) && cloudProfile(k) &&
    (direct || !resources.some(r=>r.provider===k)) && poolVendors[k].join(' ').toLowerCase().includes(q);
  const groups=Object.keys(poolVendors).filter(k=>(k==='local' && includeLocal) || (k==='loom' && loomHistory) || offerImport(k) || visible.some(u=>u.provider===k));
  if(!groups.includes(view.history)) view.history=null;
  html('pool-states',poolFilter(poolStates,'pool-status',view.status,units));
  html('pool-types',poolFilter(poolTypes,'pool-type',view.type));
  const table=groups.length?`<div class="pool-line pool-head"><span>服务商 / 计算单元</span><span>连接与调度</span><span class="pool-spec">规格</span><span class="pool-mode">接入方式</span><span class="pool-actions">操作</span></div>`+
    groups.map(k=>poolGroup(k,visible.filter(u=>u.provider===k))).join(''):'';
  const note=hint?`<div class="empty" role="status">${esc(hint)} ${looms?'<a href="#resources/nodes">我的 Loom →</a>':''}</div>`:'';
  html('build-resources',table+note || `<div class="empty">${resources.length+devices.length?'没有匹配的计算单元 <button type="button" class="n-button n-compact" data-action="pool-clear">清除筛选</button>':'暂无计算单元'}</div>`);
  show('build-jobs',!!view.history);
  if(!view.history) return html('build-jobs','');
  const records=jobs.filter(j=>j.provider===view.history);
  const manual=direct && view.history!=='loom'?resources.filter(r=>r.provider===view.history).map(buildRow).join(''):'';
  html('build-jobs',(manual?`<h3>人工交接配置</h3>${manual}`:'')+records.map(buildJobRow).join('')||'<div class="empty">暂无记录</div>');
}
function resetPoolFilters() {
  const view=poolView(); view.status='all'; view.type='all'; view.history=null; $('pool-search').value='';
}
function enrollmentLoomDevices() {
  const {looms,nodes=[]}=state.builds||{};
  const sources=Array.isArray(looms)?looms.map(loomSource):[];
  const devices=deviceUnits(nodes,sources).filter(u=>u.type==='loom');
  const hint=loomPoolHint('loom',looms,sources,devices);
  message('pool-loom-hint',hint);
  show('pool-loom-choice',devices.length>0);
  html('pool-loom-device','<option value="">全部共享设备</option>'+devices.map(u=>
    `<option value="${esc(u.key)}">${esc(u.name)} · ${esc(u.loom.label||u.loom.loomId)} · ${u.catalog?poolStates[u.status]:esc(u.usage)}</option>`).join(''));
  return devices;
}
function sshChoices() {
  if(state.mode!=='local-admin') return [];
  const {ssh_targets=[],nodes=[]}=state.builds||{};
  return ssh_targets.filter(t=>!nodes.some(n=>n.node_id===t.id));
}
function showSshTarget() {
  const target=sshChoices().find(t=>t.id===val('pool-ssh-target'));
  text('pool-ssh-hint',target?`${target.project} · ${target.directory}`:
    state.mode!=='local-admin'?'ssh配对需在原生 Hub 中操作。':
    state.builds?.ssh_targets?.length?'所有授权主机均已配对。':'请在 Hub 配置 ORCH_SSH_TARGETS 后重启。');
  $('pool-submit').disabled=!target;
  $('pool-ssh-name').disabled=$('pool-ssh-target').disabled=!target;
}
function cloudProfile(provider) {
  const catalog=state.builds?.cloud_imports;
  if(!Object.hasOwn(buildProviders,provider) || !Array.isArray(catalog)) return;
  return catalog.find(p=>p?.provider===provider && ['preset','configured'].includes(p.source) &&
    typeof p.name==='string' && p.name.trim() && typeof p.environment==='string' && p.environment &&
    typeof p.key==='string' && /^[a-f0-9]{64}$/.test(p.key));
}
const cloudSource=p=>p.source==='configured'?'Hub 配置':'内置预设';
function syncCloudMode(provider,manual=false,mode='direct') {
  const p=cloudProfile(provider),auto=!!p && !manual;
  const capable=!!p && Array.isArray(state.builds.cloud_nodes),direct=capable && auto && mode==='direct';
  const project=direct && poolProbeOnly(p);
  show('pool-cloud-direct',capable); show('pool-project-field',project); $('pool-project').disabled=!project;
  $('pool-cloud-preview').dataset.direct=direct?'yes':'';
  show('pool-cloud-modes',!!p); show('pool-cloud-preview',auto); show('pool-cloud-inputs',!auto);
  $('pool-cloud-preview').dataset.key=auto?p.key:'';
  $('build-name').disabled=$('build-env').disabled=auto || !Object.hasOwn(buildProviders,provider);
  for(const key of ['direct','auto','manual']) $('pool-cloud-'+key).setAttribute?.('aria-pressed',String(key===(direct?'direct':auto?'auto':'manual')));
  text('pool-cloud-name',auto?p.name:''); text('pool-cloud-env',auto?p.environment:'');
  text('pool-cloud-source',auto?cloudSource(p):''); text('pool-cloud-access',auto?(poolProbeOnly(p)?'仅探测':'人工交接'):'');
  const exists=auto && state.builds.resources.some(r=>r.provider===provider && r.environment===p.environment);
  $('pool-cloud-preview').dataset.existing=exists?'yes':'';
  text('pool-submit',exists?'查看已有单元':auto?'一键导入':'添加单元');
  if(direct) {
    text('pool-cloud-access','orch-node · 主动回连'); text('pool-submit','生成接入命令');
    if(project) text('pool-cloud-env','指定项目');
  } else if(capable) text('pool-submit',exists?'查看交接配置':'保存交接配置');
}
function viewCloudMatches(provider,key) {
  const p=cloudProfile(provider);
  const matches=p?.key===key && state.builds.resources.filter(r=>r.provider===provider && r.environment===p.environment);
  if(!matches?.length) return message('pool-enroll-error','配置已更新，请刷新后重试。','error');
  resetPoolFilters();
  const view=poolView(); view.closed.delete(provider);
  if(Array.isArray(state.builds.cloud_nodes)) view.history=provider;
  for(const r of matches) view.details.add('cloud:'+r.id);
  closeEnrollment(); renderPool();
  all('.pool-label[data-action="pool-detail"]').find(b=>b.dataset.id==='cloud:'+matches[0].id)?.focus();
}
function importCloud(trigger,provider,key,modal=false) {
  return guarded(trigger,async()=>{
    const p=cloudProfile(provider),rev=state.rev,auth=state.auth;
    if(!p || p.key!==key) return validation('配置已更新，请刷新后重试。');
    const result=await buildPost('import',undefined,{provider,key});
    if(state.rev!==rev || state.auth!==auth || state.page!=='pool' ||
      (modal && (!$('pool-enroll').open || val('build-provider')!==provider || $('pool-cloud-preview').dataset.key!==key))) return;
    if(result?.provider!==provider || result.environment!==p.environment || typeof result.created!=='boolean' ||
      typeof result.id!=='string' || !/^[a-f0-9]{32}$/.test(result.id)) throw Error('云端配置导入回执不匹配');
    resetPoolFilters(); poolView().closed.delete(provider);
    if(Array.isArray(state.builds.cloud_nodes)) poolView().history=provider;
    if(modal) closeEnrollment();
    if(!result.created) poolView().details.add('cloud:'+result.id);
    message('notice',Array.isArray(state.builds.cloud_nodes)?'仅保存人工交接配置，未接入设备。':result.created?`已导入 ${p.name} 配置，待连接探测。`:`已定位 ${p.environment}，原配置未修改。`);
  });
}
function syncEnrollmentProvider(method='orch') {
  const provider=val('build-provider'),loom=provider==='loom',local=provider==='local';
  const ssh=local && method==='ssh';
  $('pool-local-fields').dataset.method=ssh?'ssh':'orch';
  for(const key of ['orch','ssh']) $('pool-method-'+key).setAttribute?.('aria-pressed',String(key===(ssh?'ssh':'orch')));
  show('pool-orch-fields',local&&!ssh); show('pool-ssh-fields',ssh);
  const cloud=Object.hasOwn(buildProviders,provider),workspace=state.mode==='naccount' && !!state.account?.workspace;
  message('pool-enroll-error'); clearSecret('pool-pair');
  show('pool-cloud-fields',cloud); show('pool-loom-fields',loom); show('pool-local-fields',local);
  show('loom-executor',false); clearSecret('loom-pair'); text('loom-command','');
  syncCloudMode(provider);
  show('pool-loom-link',loom && workspace);
  if(loom) enrollmentLoomDevices();
  text('pool-pair-command',local&&!ssh?$('pair-command').textContent:'');
  if(!cloud) text('pool-submit',loom?'同步设备':ssh?'验证并配对':'生成配对码');
  $('pool-submit').disabled=loom && !workspace;
  if(ssh) {
    const choices=sshChoices();
    html('pool-ssh-target',choices.map(t=>`<option value="${esc(t.id)}">${esc(t.endpoint)} · ${esc(t.project)}</option>`).join('')||'<option value="">暂无可用主机</option>');
    $('pool-ssh-target').value=choices[0]?.id||'';
    showSshTarget();
  }
  for(const id of Object.keys(buildProviders)) show('pool-entry-'+id,id===provider);
}
async function syncLoomEnrollment() {
  if(state.mode!=='naccount' || !state.account?.workspace) return;
  const key=$('pool-loom-device').value,rev=state.rev,auth=state.auth;
  state.busy=true; $('pool-submit').disabled=true; $('pool-loom-device').disabled=true;
  message('pool-enroll-error');
  try {
    const refreshed=await refreshAll();
    if(rev!==state.rev || !$('pool-enroll').open) return;
    if(!refreshed) return message('pool-enroll-error','同步失败，请刷新重试。','error');
    const devices=enrollmentLoomDevices();
    if(!devices.length) return;
    if(key && !devices.some(u=>u.key===key)) return message('pool-enroll-error','设备已不在共享目录，请重新选择。','error');
    resetPoolFilters();
    const view=poolView(); view.type='loom'; view.closed.delete('loom');
    if(key) view.details.add(key);
    closeEnrollment(); renderPool();
    if(key) all('.pool-label[data-action="pool-detail"]').find(b=>b.dataset.id===key)?.focus();
  } finally {
    if(auth===state.auth) {
      state.busy=false; $('pool-submit').disabled=false; $('pool-loom-device').disabled=false;
    }
  }
}
async function submitEnrollment(trigger) {
  if(!connected() || state.busy || !$('pool-enroll').open) return;
  const provider=val('build-provider');
  $('build-provider').disabled=true;
  try {
    if(provider==='loom') await syncLoomEnrollment();
    else if(provider==='local') {
      if($('pool-local-fields').dataset.method==='ssh') {
        const id=val('pool-ssh-target');
        if(state.mode!=='local-admin'||!sshChoices().some(t=>t.id===id)) return showSshTarget();
        $('pool-ssh-target').disabled=$('pool-ssh-name').disabled=true;
        text('pool-submit','验证中…');
        await guarded(trigger,async()=>{
          const rev=state.rev;
          const result=await request('/v1/pairing/ssh',{method:'POST',body:{id,name:val('pool-ssh-name')}});
          if(state.rev!==rev || !$('pool-enroll').open) return;
          if(result?.node_id!==id) throw Error('SSH 配对回执不匹配');
          resetPoolFilters(); poolView().type='local'; poolView().closed.delete('local');
          closeEnrollment();
        });
        if($('pool-enroll').open) { text('pool-submit','验证并配对'); showSshTarget(); }
        return;
      }
      if(!$('pool-pair-output').hidden) {
        resetPoolFilters(); poolView().type='local'; poolView().closed.delete('local');
        closeEnrollment(); renderPool(); return;
      }
      await guarded(trigger,()=>issue('pool-pair'));
      if(!$('pool-pair-output').hidden) text('pool-submit','完成');
    }
    else if(Object.hasOwn(buildProviders,provider)) {
      const {key,existing,direct}=$('pool-cloud-preview').dataset;
      if(state.cloudJoining?.auto && !state.cloudJoining.approved) await guarded(trigger,()=>approveCloudJoin(state.cloudJoining));
      else if(state.cloudJoining) await refreshAll();
      else if(direct) await guarded(trigger,()=>startCloudJoin(provider,key));
      else if(existing) viewCloudMatches(provider,key);
      else if(key) await importCloud(trigger,provider,key,true);
      else await guarded(trigger,addBuild);
    }
  } finally { $('build-provider').disabled=!!state.cloudJoining; }
}
function closeEnrollment() {
  show('loom-executor',false); clearSecret('loom-pair'); text('loom-command',''); text('loom-executor-name','');
  if(state.cloudJoining) stopCloudJoin();
  syncCloudMode('');
  html('pool-ssh-target',''); text('pool-ssh-hint',''); $('pool-ssh-name').value='';
  $('pool-enroll').close(); $('build-add').reset(); message('pool-enroll-error');
  clearSecret('pool-pair'); html('pool-loom-device',''); message('pool-loom-hint'); text('pool-pair-command','');
  $('pool-loom-device').disabled=false; $('build-provider').disabled=false;
}
function poolAction(b) {
  const {action,id,value}=b.dataset,view=poolView();
  if(!connected()||state.busy) return;
  if(action.startsWith('pool-price')) return priceAction(b,action,id);
  if(action==='pool-bind-session') return guarded(b,bindRecoverySession);
  if(action==='pool-rejoin' || action==='pool-codex-resume') return guarded(b,async()=>{
    const {auth,rev}=state,assets=await currentCloudAssets();
    if(!assets || state.auth!==auth || state.rev!==rev || state.page!=='pool') return;
    const n=state.builds.nodes.find(n=>n.node_id===id),ctl=state.builds.control?.find(c=>c.id===id);
    const c=state.builds.cloud_nodes.find(c=>c.node_id===id);
    if(n?.online!==false || !c || c.joined ||
        ctl?.intent || ctl?.recovering || ['standby','active'].includes(ctl?.mode)) validation('设备状态已变更，请刷新后重试。');
    let command=cloudLaunchCommand(cloudEndpoint().base,id,assets,true);
    if(action==='pool-codex-resume') {
      const target=/^orch-cloud-codex_cloud-[a-f0-9]{32}-(.+)$/.exec(id);
      if(c.provider!=='codex_cloud' || !target || target[1]!==c.environment)
        validation('请核对 Codex Cloud 原设备与环境。');
      command=recoveryInstructions(c.provider,c.environment,command,ctl?.link);
    }
    try { await navigator.clipboard.writeText(command); }
    catch { validation('未获得剪贴板权限，请允许复制后重试。'); }
    if(state.auth===auth && state.rev===rev) message('notice',action==='pool-codex-resume' && !ctl?.link?
      '已复制。执行前请将 ORCH_CODEX_THREAD 设为原云会话 UUID。':'已复制重连命令。');
  });
  if(action==='pool-recover') {
    const node=state.builds.cloud_nodes.find(n=>n.node_id===id),profile=cloudProfile(node?.provider);
    if(state.cloudJoining) return;
    if(!profile || node.joined) return message('notice','设备或服务商配置已更新，请刷新后重试。','error');
    $('build-provider').value=node.provider;syncEnrollmentProvider();$('build-provider').disabled=true;
    $('pool-enroll').showModal();
    return guarded(b,async()=>{
      try {await startCloudJoin(node.provider,profile.key,node);}
      finally {if(!state.cloudJoining) $('build-provider').disabled=false;}
    });
  }
  if(action==='pool-power') return guarded(b,async()=>{
    if(value==='sleep' && !await confirmAction('休眠设备',`保留前台终端，最多待命 ${cloudAdapters[state.builds.cloud_nodes.find(n=>n.node_id===id).provider].standby} 分钟。期间服务商可能继续计费。`)) return;
    const result=await cloudControl({action:value,node_id:id});
    if(result.accepted) message('notice','已发送请求，等待设备确认。');
  });
  if(action==='pool-import') return importCloud(b,id,value);
  if(action==='pool-cloud-mode') {
    if(!state.cloudJoining) {message('pool-enroll-error'); syncCloudMode(val('build-provider'),value==='manual',value);} return;
  }
  if(action==='pool-method') {
    if(value!==$('pool-local-fields').dataset.method) syncEnrollmentProvider(value);
    return;
  }
  if(action==='pool-compose') {
    const node=state.builds.nodes.find(n=>n.node_id===id);
    if(node?.workspaces?.length && isRestrictedNode(id)) void composeRestricted(node);
    return;
  }
  if(action==='pool-add' || action==='pool-connect') {
    $('build-provider').value=id || (['loom','local'].includes(view.type)?view.type:'codex_cloud');
    syncEnrollmentProvider();
    $('pool-enroll').showModal();
    if(action==='pool-connect' && $('pool-cloud-preview').dataset.direct && $('pool-project').disabled) return submitEnrollment($('pool-submit'));
    $(id && Object.hasOwn(buildProviders,id)?(cloudProfile(id)?($('pool-project').disabled?'pool-submit':'pool-project'):'build-name'):'build-provider').focus(); return;
  }
  if(action==='pool-cancel') return closeEnrollment();
  if(action==='pool-close-policy') {state.buildConfig=null; show('build-config',false); html('bp-clients','');return;}
  if(action==='pool-close-job') {state.buildJob=null; show('build-inspector',false); html('build-details','');return;}
  if(action==='pool-clear') resetPoolFilters();
  if(action==='pool-history') view.history=view.history===id?null:id;
  if(action==='pool-status') view.status=value;
  if(action==='pool-type') {view.type=value;view.history=null;}
  if(action==='pool-group'||action==='pool-detail') {
    const set=action==='pool-group'?view.closed:view.details;
    if(!set.delete(id)) set.add(id);
  }
  renderPool();
  if(action==='pool-history' && view.history) $('build-jobs').scrollIntoView({block:'nearest'});
  if(!b.isConnected) all('#pool-states button, .compute-pool button[data-action]').find(el=>el.dataset.action===action&&el.dataset.id===id&&
    el.dataset.value===value&&el.className===b.className)?.focus({preventScroll:true});
}
