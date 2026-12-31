const buildProviders={codex_cloud:'Codex Cloud',antigravity_remote:'Antigravity Remote Agents',muse_vm:'Muse Secure VM'};
const buildAuth={unverified:'未验证',expired:'已过期，需重新认证',operator_attested:'人工确认',probe_failed:'探测失败'};
const buildState={queued:'排队中',handoff:'待人工提交',running:'已登记运行',cancel_pending:'取消待确认',timed_out:'超时待核实',
  queue_timeout:'排队超时',stopped:'超时已停止',cancelled:'已取消',succeeded:'回执通过',failed:'失败'};
const buildPost=(action,id,extra={})=>request('/v1/builds',{method:'POST',body:{action,id,...extra}});
const buildButton=(id,op,label)=>`<button type="button" class="n-button n-compact" data-action="build" data-id="${esc(id)}" data-value="${esc(op)}">${esc(label)}</button>`;
const buildFields=['project','commit','script','output','profile','timeout_secs'];
function buildRow(r) {
  const hw=r.platform, p=r.policy, button=(op,label)=>buildButton(r.id,op,label);
  const probeOnly=poolProbeOnly(r);
  const access=r.provider!=='antigravity_remote'?'':probeOnly
    ? '<code>No Project · Cloud Conversation · Request Review</code>'
    : `<code>agy login · agy --remote-agent --project ${esc(r.environment)}</code>`;
  const action=r.current_job?buildButton(r.current_job,'inspect','继续处理'):r.busy?'':button('probe',r.authentication==='expired'?'重新探测':'连接探测');
  return poolUnitRow(cloudUnit(r),action,`<p>${esc(buildProviders[r.provider])} · ${esc(r.environment)} · 人工交接 · ${r.busy?'服务商占用':'无占用'} · 排队 ${esc(r.queued)}</p>
    <p>${probeOnly?'仅限探测':esc([p?.project||'未授权项目',p?.profile,p?.commit?.slice(0,12)].filter(Boolean).join(' · '))}${r.current_job?' · 当前任务 '+esc(r.current_job):''}</p>
    <p>${esc(r.id)} · 最近探测 ${esc(dateTime(r.last_probe_ms))} · 错误 ${esc(r.last_error||'—')}</p>
    <p>${hw?esc(`${hw.os} ${hw.arch} · Rust ${hw.toolchain} · CPU ${hw.cpu??'未知'} · 内存 ${hw.memory_mib??'未知'} MiB · 可用磁盘 ${hw.disk_mib??'未知'} MiB`):'平台未验证'}</p>
    <p>服务商额度、并发与时限未知 · 无自动提交、实时日志或远程取消</p>
    <div class="n-row">${access}
    ${!probeOnly&&!r.current_job&&!r.queued?button('configure',p?'修改项目授权':'项目授权'):''}${r.enabled?button('disable','停用'):!probeOnly&&r.connected&&p?button('enable','启用'):''}${button('disconnect','断开')}</div>`);
}
function buildJobRow(j) {
  const b=(op,label)=>buildButton(j.id,op,label);
  const name=state.builds.resources.find(r=>r.id===j.resource_id)?.name||buildProviders[j.provider]||'Loom';
  const tone=j.state==='succeeded'?'ok':j.state==='failed'?'bad':'idle';
  return `<article class="pool-job"><span class="pool-name" title="${esc(j.id)}"><strong>${esc(name)}</strong><small>${j.principal==='probe'?'连接探测':esc(j.project+' · '+j.profile+' · '+j.commit.slice(0,12))}</small></span>
    <span class="pool-status ${tone}">${esc(buildState[j.state])}</span><time>${esc(dateTime(j.updated_ms))}</time>
    <div class="pool-actions">${b('inspect',j.state==='handoff'?'查看脚本并登记':j.state==='running'?'导入回执与查看日志':'详情与日志')}${j.state==='queued'?b('handoff','接单'):''}
    ${['queued','handoff','running'].includes(j.state)?b('cancel','取消'):''}${['timed_out','cancel_pending'].includes(j.state)?b('confirm_stopped','核实停止'):''}
    ${j.state==='succeeded'?b('artifact','下载 ZIP')+b('manifest','下载清单'):''}</div></article>`;
}
async function refreshBuilds(current) {
  const account=state.account;
  const [data,nodes,looms,control]=await Promise.all([request('/v1/builds'),request('/v1/nodes'),
    loadLoomCatalogs(current).catch(e=>{
      if(e.status===401 || e.status===403 || e.name==='AbortError') throw e;
      return {error:true};
    }),account?.cloudLaunch?cloudControl({action:'status'}):[]]);
  if(!current() || state.account!==account) return;
  state.builds={...data,nodes,looms,control};
  if(state.cloudJoining) checkCloudJoin();
  renderPool();
  const job=state.buildJob;
  if(job && (!data.jobs.some(j=>j.id===job.id && j.state===job.state) || job.state==='handoff')) {
    await inspectBuild(job.id,current);
  }
}
async function addBuild() {
  const rev=state.rev;
  await buildPost('add',undefined,{name:val('build-name'),environment:val('build-env'),provider:val('build-provider')});
  if(rev===state.rev) {
    poolView().closed.delete(val('build-provider'));
    resetPoolFilters();
    if(Array.isArray(state.builds?.cloud_nodes)) {
      poolView().history=val('build-provider');
      message('notice','仅保存人工交接配置，未接入设备。');
    }
    closeEnrollment();
  }
}
function cloudEndpoint() {
  const {origin,hostname,protocol}=location;
  const local=['127.0.0.1','localhost','[::1]'].includes(hostname);
  if((protocol!=='https:' && !(local && protocol==='http:')) ||
     !/^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/.test(origin)) validation('请使用 HTTPS 控制面。');
  if(state.mode==='naccount') {
    const id=state.account?.workspace;
    if(!/^[a-f0-9]{64}$/.test(id)) validation('工作区无效，请重新登录。');
    return {base:`${origin}/w/${id}`,local};
  }
  if(state.mode!=='local-admin') validation('未确认控制面身份。');
  return {base:origin,local};
}
function cloudCommand(base,id) {
  return `(set -e; umask 077
dir="$HOME/.orch/${id}"
mkdir -p "$dir/projects/build" "$dir/scratch"
run() { orch-node --hub '${base}' --node-id '${id}' --projects-root "$dir/projects" --scratch-dir "$dir/scratch" --state-file "$dir/node.json" "$@"; }
if [[ -f "$dir/node.json" ]]; then run; else
  read -rsp 'Orch code: ' code
  printf '%s\\n' "$code" | run --pair-code -
fi)`;
}
const cloudJoinRequest=body=>request('/v1/cloud-joins',{method:'POST',body});
const cloudControl=body=>request('/v1/cloud-control',{method:'POST',body});
const cloudAdapters={
  codex_cloud:{hint:'在 Codex 云端交互终端运行，需允许访问此站点的 HTTPS / WSS。',project:false,standby:30},
  antigravity_remote:{hint:'核对 Remote 和项目 ID，仅在对应云会话的 Terminal 运行，不要使用本机终端。',project:true,standby:60},
  muse_vm:{hint:'在 Muse 隔离 VM 内运行；不支持持续运行或查看输出时请改用人工交接。',project:false,standby:15},
};
function checkedCloudAssets(assets) {
  const {node,bootstrap}=assets||{};
  if(![node,bootstrap].every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v))) validation('安装包校验信息无效。');
  return {node,bootstrap};
}
// Deployments rotate both content-addressed assets without rotating the session.
async function currentCloudAssets() {
  const {account,auth,rev}=state;
  if(state.mode!=='naccount' || !account?.cloudLaunch) validation('当前工作区不支持云端重连。');
  const info=await request('/auth/session',{token:''});
  if(state.auth!==auth || state.rev!==rev || state.account!==account || state.page!=='pool') return;
  if(info?.mode!=='naccount' || info.configured!==true || !info.session ||
      info.session.workspace!==account.workspace || info.session.guard!==account.guard)
    validation('工作区或会话已变更，请刷新后重试。');
  return checkedCloudAssets(info.session.cloudLaunch);
}
function cloudLaunchCommand(base,id,assets,reconnect=false,attempt='') {
  const {node,bootstrap}=checkedCloudAssets(assets);
  if(!/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(id)) validation('云端设备标识无效。');
  if(attempt && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(attempt)) validation('恢复标识无效。');
  const check=reconnect?`test -f "$HOME/.orch/${id}/node.json" || { echo 'Orch: device state missing' >&2; exit 1; }\n`:'';
  return `(set -eu; umask 077
if [ ! -w "$HOME" ] && [ ! -d "$HOME/.orch/${id}" ]; then
  home="/tmp/orch-home-$(id -u)"
  if ! mkdir -m 700 -- "$home" 2>/dev/null; then
    [ ! -L "$home" ] && [ -d "$home" ] && [ "$(stat -c '%u:%a' -- "$home")" = "$(id -u):700" ] || { echo 'Orch: unsafe temporary home' >&2; exit 1; }
  fi
  export HOME="$home"
fi
${check}tmp=$(mktemp); trap 'rm -f -- "$tmp"' EXIT
curl -qfsS --max-time 30 --max-filesize 65536 '${location.origin}/orch-launch-${bootstrap}' -o "$tmp"
printf '%s  %s\\n' '${bootstrap}' "$tmp" | sha256sum -c - >/dev/null
python3 -I "$tmp" '${base}' '${id}' '${node}' --managed${attempt?` '${attempt}'`:''})`;
}
function codexResumeCommand(environment,command,link) {
  if(typeof command!=='string' || !command || command.split('\n').includes('ORCH_CODEX_STDIN')) validation('重连命令无效。');
  const match=typeof link==='string' && /^https:\/\/chatgpt\.com\/local\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(link);
  if(link && !match) validation('请核对 Codex Cloud 原会话链接。');
  // A saved environment is not a running computer. Never turn a failed resume
  // into a cloud exec submission. Keep the prompt out of the local argv.
  const thread=match?`'${match[1]}'`:'"${ORCH_CODEX_THREAD:-}"';
  return `(set -eu
thread=${thread}
[[ "$thread" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || { echo 'Orch: set ORCH_CODEX_THREAD to the original Cloud thread UUID' >&2; exit 1; }
codex exec --cloud resume "$thread" - <<'ORCH_CODEX_STDIN'
仅在原 Codex Cloud 会话的隔离 Linux x86_64 环境 ${environment} 运行，不用本机、关联设备或其他环境。先确认原有 Rust 工具链可用，必要时仅为本进程恢复先前已核验的工具链 PATH。环境不符、工具链缺失或已有节点运行时停止。只执行下方 Bash 一次，保持前台，最长 15 分钟。不要改仓库、安装工具链、读取或输出凭据、重试或另建任务。只反馈启动状态；若显示 Orch recovery code 则仅回报该设备码并等待本人授权。
${command}
ORCH_CODEX_STDIN
)`;
}
function recoveryInstructions(provider,environment,command,link) {
  if(typeof environment!=='string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(environment)) validation('目标环境无效。');
  if(provider==='codex_cloud') return codexResumeCommand(environment,command,link);
  const prompt=`仅在指定的隔离 Linux 云环境运行下面的 Bash 一次，保持前台，不修改仓库，不读取或输出凭据。若出现 Orch recovery code 只回报该设备码并等待本人授权；服务商拒绝时停止，不重试。\n${command}`;
  if(provider==='antigravity_remote' && environment.toLowerCase()!=='outside-of-project')
    return `agy --remote-agent --project '${environment}'`;
  if(provider==='muse_vm') return prompt;
  validation('不支持该云环境。');
}
function setRecoveryLink(link) {
  $('recovery-link').value=link||'';
  const target=$('recovery-open');
  target.removeAttribute('href');show('recovery-open',false);
  const join=state.cloudJoining;
  if(join?.attempt) {
    const method={codex_cloud:link?'续接 Codex 原会话 · Bash':'续接原会话 · 需设置 ORCH_CODEX_THREAD',
      antigravity_remote:'打开远程项目 · 交互式 CLI',muse_vm:'Muse 会话指令'};
    text('recovery-command','');
    text('recovery-method',method[join.provider]);
    text('recovery-command',recoveryInstructions(join.provider,join.environment,$('cloud-command').textContent,link));
  }
  if(!link) return;
  const host={codex_cloud:'chatgpt.com',muse_vm:'muse.ai',antigravity_remote:'antigravity.google.com'}[state.cloudJoining.provider];
  if(!link.startsWith(`https://${host}/`)) return;
  target.href=link;show('recovery-open',true);
}
async function bindRecoverySession() {
  const join=state.cloudJoining;
  if(!join?.attempt) return;
  const result=await cloudControl({action:'bind_session',node_id:join.id,link:val('recovery-link')});
  if(state.cloudJoining===join) setRecoveryLink(result.link);
}
async function approveCloudJoin(join) {
  const pin=val('cloud-pin');
  if(!/^[0-9]{8}$/.test(pin)) validation('请输入云端显示的 8 位设备码。');
  let result;
  if(join.attempt && (!await confirmAction('授权新环境','新设备领取授权后，原环境凭据将立即失效。请核对云端显示的恢复码。') || state.cloudJoining!==join || state.auth!==join.auth)) return;
  try {result=join.attempt?await cloudControl({action:'confirm_recovery',node_id:join.id,pin,attempt:join.attempt}):
    await cloudJoinRequest({action:'approve',node_id:join.id,pin});}
  catch(e) {
    if(state.cloudJoining!==join || state.auth!==join.auth) return;
    if(e.status===410) return expireCloudJoin();
    throw e;
  }
  if(state.cloudJoining!==join || state.auth!==join.auth) return;
  if(result?.approved!==true) throw Error('未能确认设备授权');
  join.approved=true; $('cloud-pin').value=''; show('cloud-pin-wrap',false);
  text('cloud-join-status','已授权，等待设备回连'); text('pool-submit','检查连接');
}
const antigravityRemote='https://antigravity.google.com/remote';
function joinTarget(p,recovering) {
  const input=!recovering && poolProbeOnly(p);
  let id=input?val('pool-project'):recovering?recovering.environment:p.environment;
  const project=cloudAdapters[p.provider]?.project;
  let session='';
  // Only the editable field can contain a link. Never reinterpret a registered identity.
  if(input && project && id.startsWith(antigravityRemote)) {
    const match=/^(?:\/(?:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}))?)?\?project=(.+)$/.exec(id.slice(antigravityRemote.length));
    if(!match) validation('请使用 Remote 项目或云会话链接。');
    session=match[1]||''; id=match[2];
  }
  if(typeof id!=='string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(id) ||
     (project && id.toLowerCase()==='outside-of-project')) validation('请填写可执行任务的项目 ID。');
  return {environment:id,session};
}
async function startCloudJoin(provider,key,recovering=null) {
  const {base,local}=cloudEndpoint(),p=cloudProfile(provider),auth=state.auth,rev=state.rev;
  if(!p || key!==p.key) validation('配置已更新，请刷新后重试。');
  const {environment,session}=joinTarget(p,recovering);
  const auto=state.mode==='naccount' && !!state.account?.cloudLaunch;
  if(recovering && !auto) validation('当前工作区不支持恢复。');
  const previous=recovering && state.builds.control.find(x=>x.id===recovering.node_id);
  const assets=recovering && await currentCloudAssets();
  if(recovering && (!assets || !$('pool-enroll').open || state.auth!==auth || state.rev!==rev)) return;
  const r=recovering?{...await cloudControl({action:previous?.recovering?'continue_recovery':'recover',node_id:recovering.node_id}),node_id:recovering.node_id,assets}:
    auto?await cloudJoinRequest({action:'start',provider,key,environment}):await buildPost('pair_cloud',undefined,{provider,key,environment});
  if(state.auth!==auth || state.rev!==rev || !$('pool-enroll').open || state.page!=='pool') return;
  const match=/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-([a-zA-Z0-9_.-]+)$/.exec(r?.node_id);
  if(!match || match[1]!==provider || match[2]!==environment || (!auto && !/^orch_cloud_[a-f0-9]{48}$/.test(r.pairing_code)) ||
    !Number.isSafeInteger(r.expires_at_ms) || r.expires_at_ms<=Date.now() || r.expires_at_ms>8640000000000000) throw Error('云端配对回执无效或已过期');
  if(recovering && !r.attempt) validation('未取得恢复标识。');
  const command=auto?cloudLaunchCommand(base,r.node_id,r.assets,false,r.attempt):cloudCommand(base,r.node_id);
  const join=state.cloudJoining={id:r.node_id,provider,environment,expires:r.expires_at_ms,auth,auto,attempt:r.attempt};
  show('pool-cloud-modes',false); show('pool-project-field',false); $('pool-project').disabled=true;
  text('pool-cloud-env',environment); text('cloud-command',command);
  if(provider==='antigravity_remote') {
    const entry=$('pool-entry-antigravity_remote');
    entry.href=antigravityRemote+(session?'/'+session:'')+'?project='+environment;
    if(session) entry.textContent='返回云会话 ↗';
  }
  text('cloud-network',local?'仅限本机联调。云端设备请从公网 HTTPS 控制面生成命令。':auto?cloudAdapters[provider].hint:'在已安装 orch-node 的目标设备上用 Bash 运行，按提示输入配对码。');
  show('pool-cloud-join',true); show('cloud-pin-wrap',auto); show('cloud-pair-output',!auto);
  if(recovering) {
    text('pool-enroll-title','恢复计算单元');show('cloud-recovery',true);
    const interactive=provider==='antigravity_remote';
    setRecoveryLink(previous?.link);
    text('cloud-network',interactive?'云端可能计费；用 /projects 核对项目 ID，仅在匹配的云端终端运行下方 Bash。':'原凭据可用时自动重连。仅在新环境显示恢复码时授权，云端任务可能计费。');
  }
  if(auto) {
    text('pool-cloud-access','Linux x86_64 · 自动安装');
    text('cloud-join-status',`${recovering?'等待恢复':'等待授权'} · ${dateTime(join.expires)} 到期`);
    text('pool-submit',recovering?'授权新环境':'授权设备'); $('cloud-pin').value='';
    if(recovering && r.claimed) {
      join.approved=r.approved===true;
      show('cloud-pin-wrap',!join.approved);
      text('cloud-join-status',join.approved?'已授权，等待设备回连':'已收到恢复请求，请核对原终端设备码');
      if(join.approved) text('pool-submit','检查连接');
      text('cloud-network','已有终端在等待，请勿重复启动。');
    }
  } else {
    text('cloud-pair-secret',r.pairing_code); text('cloud-pair-expiry',`一次性配对码 · 到期 ${dateTime(join.expires)}`);
    text('cloud-join-status','等待设备回连'); text('pool-submit','检查连接');
  }
  const poll=async()=>{
    if(state.cloudJoining!==join || state.auth!==auth) return;
    if(Date.now()>=join.expires) return expireCloudJoin();
    if(!document.hidden && !state.busy) {
      const refreshed=await refreshAll();
      if(state.cloudJoining===join && (!auto || join.approved)) message('pool-enroll-error',refreshed?'':'无法核实连接，正在重试。','error');
    }
    if(state.cloudJoining===join) join.timer=setTimeout(poll,3000);
  };
  join.timer=setTimeout(poll,3000);
}
function stopCloudJoin() {
  const join=state.cloudJoining;
  clearTimeout(join.timer); state.cloudJoining=null;
  if(join.provider==='antigravity_remote') {
    $('pool-entry-antigravity_remote').href=antigravityRemote;
    text('pool-entry-antigravity_remote','Antigravity 项目 ↗');
    $('pool-project').value=join.environment;
  }
  if(join.auto && !join.approved && join.auth===state.auth && Date.now()<join.expires) {
    void (join.attempt?cloudControl({action:'cancel_recovery',node_id:join.id,attempt:join.attempt}):cloudJoinRequest({action:'cancel',node_id:join.id})).catch(e=>{
      if(join.auth===state.auth && e.status!==410) message('notice','未确认撤销，请等待设备授权到期。','error');
    });
  }
  $('cloud-pin').value=''; show('cloud-pin-wrap',false);
  if(join.attempt) {
    show('cloud-recovery',false);setRecoveryLink('');text('recovery-command','');text('pool-enroll-title','添加单元');
    $('recovery-extra').open=false;
  }
  clearSecret('cloud-pair'); text('cloud-command',''); show('pool-cloud-join',false);
}
function expireCloudJoin() {
  stopCloudJoin(); syncEnrollmentProvider();
  $('build-provider').disabled=false;
  message('pool-enroll-error','未确认设备上线，请先检查设备管理与网络连接。','error');
}
function checkCloudJoin() {
  const j=state.cloudJoining;
  if(j.auth!==state.auth || !$('pool-enroll').open) return;
  const c=state.builds.cloud_nodes?.find(c=>c.node_id===j.id && c.provider===j.provider && c.environment===j.environment);
  if(!c) return;
  if(j.attempt && !c.joined) return;
  j.approved=true; $('cloud-pin').value=''; show('cloud-pin-wrap',false); text('pool-submit','检查连接');
  clearSecret('cloud-pair');
  const node=state.builds.nodes.find(n=>n.node_id===j.id);
  if(!c.joined || !['ready','busy'].includes(c.status) || !node?.online || !node.workspaces?.length) {
    text('cloud-join-status',c.status==='low_disk'?'磁盘不足':'已配对，等待有效心跳'); return;
  }
  resetPoolFilters(); poolView().closed.delete(j.provider); poolView().details.add('node:'+j.id);
  closeEnrollment(); message('notice',`${poolVendors[j.provider][1]} · ${j.environment} ${j.attempt?'已恢复连接':'已加入计算单元池'}`);
}
const canBuild=c=>c.expires_at_ms>Date.now() && c.scopes.some(s=>s==='builds_use'||s==='admin');
async function editBuildPolicy(id,current) {
  const r=state.builds.resources.find(x=>x.id===id); if(!r) return;
  state.buildConfig=null; show('build-config',false); html('bp-clients','');
  const clients=(await loadClients()).filter(canBuild);
  if(!current()) return;
  const previous=r.policy?.clients||[];
  const removed=previous.filter(key=>!clients.some(c=>c.token_id===key));
  state.buildConfig={id,clients,removed,environment:r.environment,policy:r.policy};
  text('build-selected',r.name+' · '+r.environment);
  for(const k of buildFields) $('bp-'+k).value=r.policy?.[k]??(k==='timeout_secs'?'900':'');
  const options=clients.map(c=>`<label class="n-row"><input type="checkbox" name="build-client" value="${esc(c.token_id)}"${previous.includes(c.token_id)?' checked':''}>
    ${esc(c.label)} · ${esc(c.token_id)} · ${c.scopes.includes('admin')?'管理员 · ':''}到期 ${esc(dateTime(c.expires_at_ms))}</label>`);
  html('bp-clients',(options.join('')||'<span class="n-muted">暂无有效的编译授权</span>')+
    (removed.length?`<span role="alert">保存将移除失效授权：${esc(removed.join('、'))}</span>`:''));
  show('build-config',true); $('bp-project').focus();
}
async function saveBuildPolicy() {
  const rev=state.rev,config=state.buildConfig; if(!config) return;
  const {id,clients,removed,environment}=config;
  const selected=all('#bp-clients input[name="build-client"]:checked').map(el=>el.value);
  const grants=clients.filter(c=>selected.includes(c.token_id));
  if(grants.length!==selected.length || selected.length>32 || !grants.every(canBuild)) validation('请重新核对授权，最多选择 32 个有效客户端。');
  const policy=Object.fromEntries(buildFields.map(k=>[k,val('bp-'+k)]));
  Object.assign(policy,{timeout_secs:Number(policy.timeout_secs),clients:selected,
    target:'x86_64-unknown-linux-gnu',max_cost_cents:0,concurrency:1});
  const names=grants.map(c=>`${c.label}（${c.token_id}）`).join('、')||'仅管理员';
  const summary=`${environment} · ${policy.project}@${policy.commit} · ${policy.profile} · ${policy.timeout_secs} 秒。已审核 ${policy.script}、锁文件和 ${policy.output}？编译与结果访问：${names}。${removed.length?'移除失效授权 '+removed.length+' 项。':''}保存后停用。`;
  if(!await confirmAction('保存授权',summary) || rev!==state.rev || state.buildConfig!==config) return;
  const latest=(await loadClients()).filter(canBuild); if(rev!==state.rev) return;
  if(grants.some(c=>!latest.some(x=>x.token_id===c.token_id && x.label===c.label && x.expires_at_ms===c.expires_at_ms)) ||
     JSON.stringify(state.builds.resources.find(r=>r.id===id)?.policy)!==JSON.stringify(config.policy))
    validation('授权已变化，请重新打开项目授权。');
  await buildPost('configure',id,{policy});
  if(rev===state.rev) { show('build-config',false); state.buildConfig=null; html('bp-clients',''); }
}
async function inspectBuild(id,current) {
  const j=await buildPost('inspect',id); if(!current()||j.id!==id) return;
  if(state.buildJob?.id!==id) { $('build-running').reset(); $('build-finish').reset(); }
  state.buildJob=j;
  const loom=j.provider==='loom';
  const env=loom?j.destination||'设备授权或连接不可用':state.builds.resources.find(r=>r.id===j.resource_id)?.environment;
  const probePath=j.provider==='antigravity_remote' && j.principal==='probe' && ['handoff','running'].includes(j.state)
    ? `<code>Workspace → orch-probe-${esc(j.id)}/receipt.json</code>`:'';
  html('build-details',`<strong>${esc(j.project)} · ${esc(buildState[j.state])}</strong>
    <p>${esc(loom?'Loom':buildProviders[j.provider])} · ${esc(env)} · ${esc(j.id)} · ${esc(j.remote_id||'未登记')} · ${esc(j.principal)}</p>
    <p>${esc(j.commit)} · 截止 ${esc(dateTime(j.deadline_ms))}</p>${probePath}<pre>${esc(j.logs.join('\n'))}</pre>
    ${j.manifest?`<pre>${esc(JSON.stringify(j.manifest,null,2))}</pre>`:''}
    ${j.script?`<p class="callout callout--warn">${loom?'仅在上述设备的隔离 Linux 环境手动执行一次，不会自动下发。':'仅在已确认无新增费用的授权云端隔离会话执行一次，禁止改码、发布或部署。'}</p>
    ${j.script_sha256?`<code>脚本 SHA-256 · ${esc(j.script_sha256)}</code>`:''}
    ${buildButton(j.id,'copy',loom?'复制交接脚本':'复制云端脚本')}<pre id="build-script">${esc(j.script)}</pre>`:''}`);
  show('build-inspector',true); show('build-running',j.state==='handoff'); show('build-finish',j.state==='running');
}
async function registerBuild() {
  const rev=state.rev,j=state.buildJob,remote_id=val('build-remote');
  if(!await confirmAction('登记运行',`已在${j.provider==='loom'?'指定设备':'官方远程会话'} ${remote_id} 核实任务 ${j.id} 启动且无新增费用？`)||rev!==state.rev) return;
  await buildPost('running',j.id,{remote_id}); if(rev===state.rev) await inspectBuild(j.id,()=>rev===state.rev);
}
async function buildDigest(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
}
async function checkedBuildBytes(manifest,encoded) {
  if(typeof encoded!=='string' || encoded.length>1398104 || !Number.isInteger(manifest.size) ||
     manifest.size<182 || manifest.size>1048576 || encoded.length!==4*Math.ceil(manifest.size/3) ||
     typeof manifest.sha256!=='string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) validation('产物校验失败。');
  let raw;
  try { raw=atob(encoded); } catch { validation('产物编码无效。'); }
  if(raw.length!==manifest.size || !raw.startsWith('PK\x03\x04') || raw.slice(30,44)!=='result.bin\x7fELF' || btoa(raw)!==encoded)
    validation('产物校验失败。');
  const bytes=Uint8Array.from(raw,s=>s.charCodeAt(0));
  if(await buildDigest(bytes)!==manifest.sha256) validation('产物校验失败。');
  return bytes;
}
// Reject unrelated JSON and private console output before any upload. The Hub
// independently validates the full ZIP structure, CRC, ELF and stored job.
async function checkBuildReceipt(receipt,j,timeout) {
  const exact=(value,keys)=>value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
  const m=receipt?.manifest,p=receipt?.platform,s=m?.spec;
  const fields=['id','resource_id','provider','project','commit','profile','target'];
  if(!exact(receipt,['manifest','platform','lines','zip_base64']) ||
     !exact(m,['spec','exit_code','elapsed_ms','filename','size','sha256','toolchain']) ||
     !exact(p,['os','arch','toolchain','cpu','memory_mib','disk_mib']) ||
     !exact(s,[...fields,'timeout_secs']) || !fields.every(k=>typeof s[k]==='string' && s[k]===j[k]) ||
     !Number.isInteger(timeout) || s.timeout_secs!==timeout) validation('任务与回执不匹配。');
  const {lines,zip_base64}=receipt;
  if(p.os!=='Linux' || p.arch!=='x86_64' || typeof p.toolchain!=='string' || !/^[\w][\w.-]{0,79}$/.test(p.toolchain) ||
     ![p.cpu,p.memory_mib,p.disk_mib].every(n=>n===null || (Number.isSafeInteger(n)&&n>=0)) ||
     m.toolchain!==p.toolchain || m.filename!=='build.zip' || !Number.isInteger(m.exit_code) ||
     m.exit_code<-2147483648 || m.exit_code>2147483647 || !Number.isInteger(m.elapsed_ms) || m.elapsed_ms<0 || m.elapsed_ms>timeout*1000 ||
     !Array.isArray(lines) || !lines.length || lines.length>128 ||
     !lines.every(l=>typeof l==='string' && /^(?:(?:source|build|test) (?:ok|failed)|(?:output|toolchain|rustc lookup|cargo lookup) failed|rustc E\d{4})$/.test(l)))
    validation('回执格式、平台或日志无效，未上传。');
  if(m.exit_code!==0) {
    if(m.size!==0 || m.sha256!=='' || zip_base64!=='') validation('失败回执不能携带产物。');
    return;
  }
  if(!/^\d/.test(m.toolchain) || (j.platform && j.platform.toolchain!==m.toolchain) || lines.some(l=>l.endsWith(' failed')) ||
     !lines.includes('source ok') || !lines.includes('build ok') || (j.principal==='probe'&&!lines.includes('test ok')))
    validation('缺少匹配的构建或测试证据。');
  await checkedBuildBytes(m,zip_base64);
}
async function finishBuild() {
  const rev=state.rev,j=state.buildJob,file=$('build-file').files[0];
  const raw=$('build-raw').value,expected=$('build-digest').value.trim().toLowerCase();
  if(file && (raw || expected)) validation('请只选文件或粘贴原文，不能同时使用。');
  if(file ? file.size>1600000 : !raw || raw.length>1600000) validation('请选择或粘贴不超过 1.6 MB 的回执。');
  if(!file) {
    const bytes=new TextEncoder().encode(raw);
    if(bytes.length>1600000 || !/^[a-f0-9]{64}$/.test(expected) || await buildDigest(bytes)!==expected)
      validation('请核对回执原文和云端回执 SHA-256，未上传。');
  }
  const unchanged=()=>rev===state.rev && state.buildJob===j && $('build-file').files[0]===file &&
    $('build-raw').value===raw && $('build-digest').value.trim().toLowerCase()===expected;
  let receipt;
  try { receipt=JSON.parse(file?await file.text():raw); } catch { validation('无法解析回执。'); }
  if(!j || j.state!=='running' || !unchanged()) validation('任务与回执不匹配。');
  const timeout=j.principal==='probe'?300:state.builds.resources.find(r=>r.id===j.resource_id)?.policy?.timeout_secs;
  await checkBuildReceipt(receipt,j,timeout);
  if(!unchanged()) return;
  const m=receipt.manifest;
  if(!await confirmAction('上传回执',`${j.remote_id} · ${j.project}@${j.commit} · 退出码 ${m.exit_code} · ${m.sha256||'无产物'}。已核对执行设备、测试结果、零新增费用和文件来源？`)||!unchanged()) return;
  await buildPost('finish',j.id,{remote_id:j.remote_id,receipt});
  if(rev===state.rev) { $('build-finish').reset(); await inspectBuild(j.id,()=>rev===state.rev); }
}
async function downloadBuild(id,op,current) {
  const {manifest,zip_base64}=await buildPost('artifact',id);
  if(manifest?.spec?.id!==id) validation('任务与回执不匹配。');
  const bytes=await checkedBuildBytes(manifest,zip_base64);
  if(!current()) return;
  const zip=op==='artifact', a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([zip?bytes:JSON.stringify(manifest,null,2)],{type:zip?'application/zip':'application/json'}));
  a.download=id+(zip?'-build.zip':'-manifest.json'); a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
async function buildAction(id,op) {
  const rev=state.rev,current=()=>rev===state.rev;
  if(op==='probe_loom' || op==='pair_loom' || op==='otter_compute') {
    const {nodes,looms}=state.builds;
    const unit=Array.isArray(looms)&&deviceUnits(nodes,looms.map(loomSource)).find(u=>u.target?.id===id);
    if(!unit?.target?.available || !unit.verified || unit.status==='busy' || unit.resource?.queued) validation('设备状态已变化，请刷新。');
    if(op!=='probe_loom') {
      const {base}=cloudEndpoint(),{epoch,node_id,compute_until,host_id}=unit.target;
      if(state.mode!=='naccount'||!/^orch-loom-[a-f0-9]{64}$/.test(node_id)||!(compute_until>Date.now())) validation('设备目录已过期，请刷新。');
      const otter=op==='otter_compute',managed=unit.raw.isLocal===true || otter;
      if(otter && (unit.raw.isLocal!==false || !unit.raw.apps.some(a=>a.appId==='otter' && a.connected===true) ||
        typeof host_id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(host_id))) validation('请核对 Loom 中的 Otter 设备及连接。');
      const r=managed?null:await buildPost(op,id,{epoch});
      if(!current() || state.page!=='pool') return;
      if(!managed && (r?.node_id!==node_id || !/^orch_loom_[a-f0-9]{48}$/.test(r.pairing_code) || !Number.isSafeInteger(r.expires_at_ms) || r.expires_at_ms<=Date.now())) validation('配对回执无效。');
      $('build-provider').value='loom'; syncEnrollmentProvider(); $('build-provider').disabled=true;
      $('pool-loom-device').value=unit.key; $('pool-loom-device').disabled=true;
      if(managed) {
        text('loom-executor-name',otter?'在 Loom 主机上：设置 → 网络 → Orch 本机计算 → Otter 设备计算':`「${unit.name}」Loom 设置 → 网络 → Orch 本机计算`);
        text('loom-command',otter?`loom orch otter-enable "${host_id}"`:'loom orch enable "<项目父目录>"');
      } else {
        text('loom-executor-name',`仅在「${unit.name}」运行，替换目录路径`);
        text('loom-command',`orch-node --hub "${base}" --node-id ${node_id} --projects-root "<项目父目录>" --state-file "<私有状态目录>/${node_id}.json" --pair-code -`);
        text('loom-pair-secret',r.pairing_code); text('loom-pair-expiry',`通过标准输入提供配对码 · 到期 ${dateTime(r.expires_at_ms)}`);
        show('loom-pair-output',true);
      }
      show('loom-executor',true); $('pool-enroll').showModal();
      return;
    }
    if(!await confirmAction('编译探测',`${unit.env} · ${unit.name}：生成 Rust 探测脚本，需在指定设备手动运行。`)||!current()) return;
    const job=await buildPost(op,id,{epoch:unit.target.epoch});
    if(!current()) return;
    if(job.provider!=='loom'||job.resource_id!==id||!job.id) validation('设备与交接单不匹配。');
    await inspectBuild(job.id,current); if(current()) $('build-inspector').scrollIntoView();
    return;
  }
  if(op==='copy') {
    const job=state.buildJob;
    if(job?.id!==id || job.state!=='handoff' || !job.script) validation('请先核对当前交接单。');
    const loom=job.provider==='loom';
    if(!await confirmAction(loom?'复制交接脚本':'复制云端脚本',`确认 ${job.project} · ${id} 尚未提交，且已核对目标设备、隔离与零新增费用？`)||!current()) return;
    await inspectBuild(id,current); if(!current()) return;
    const fresh=state.buildJob;
    if(fresh?.id!==id || fresh.state!=='handoff' || fresh.overdue || fresh.script!==job.script || (loom&&(!fresh.destination||fresh.destination!==job.destination)))
      validation('任务或授权已变化，未复制。请核对原会话。');
    try { await navigator.clipboard.writeText(fresh.script); }
    catch { validation('未获得剪贴板权限，请手动复制。'); }
    if(current()) message('notice',loom?'已复制，请仅在指定设备执行一次。':'已复制，请仅在指定云端会话执行一次。');
    return;
  }
  if(op==='configure') return editBuildPolicy(id,current);
  if(op==='artifact'||op==='manifest') return downloadBuild(id,op,current);
  if(op==='inspect') { await inspectBuild(id,current); if(current()) $('build-inspector').scrollIntoView(); return; }
  const prompt={probe:'仅创建最小 Rust 探测单，不会自动启动云任务。',handoff:'锁定供应商槽位，先确认额度与仓库授权。',
    confirm_stopped:'已核实远端进程停止或从未提交？确认后会释放槽位。',cancel:'已交接的任务仍须在执行端取消。',
    disconnect:'探测记录将失效，不会注销供应商或停止远程任务。',enable:'允许授权客户端申请该项目的人工编译？',disable:'暂停新申请和未交接的任务？'}[op];
  if(!prompt||!await confirmAction('确认操作',prompt)||!current()) return;
  const result=await (['enable','disable'].includes(op)?buildPost('enable',id,{enabled:op==='enable'}):buildPost(op,id));
  if(current() && ['handoff','probe'].includes(op)) { await inspectBuild(result.id,current); if(current()) $('build-inspector').scrollIntoView(); }
}
