const capacityInputs=['max-cpu','min-mem','min-disk','min-slots'];
function requirements() {
  const values=capacityInputs.map((key,i)=>{
    const value=Number(val(key)||[100,0,1,1][i]);
    if(!Number.isSafeInteger(value) || value<(i<2?0:1) || value>(i===0?100:4294967295)) validation('请检查资源需求数值。');
    return value;
  });
  const tags=val('need-tags').split(/[,，]/).map(t=>t.trim()).filter(Boolean);
  if(tags.length>32 || tags.some(t=>t.length>128 || t.startsWith('orch:capacity:'))) validation('能力标签格式无效。');
  return {values,tags};
}
function capacityTags() {
  const {values,tags}=requirements();
  if(capacityInputs.some(val)) tags.push('orch:capacity:'+values.join(':'));
  return tags.length || state.clone?.required_tags?.length?tags:null;
}
function restoreCapacity(tags) {
  const specs=tags.filter(t=>t.startsWith('orch:capacity:'));
  if(specs.length===1 && /^orch:capacity:\d+:\d+:\d+:\d+$/.test(specs[0])) {
    specs[0].split(':').slice(2).forEach((v,i)=>$(capacityInputs[i]).value=v);
    tags=tags.filter(t=>t!==specs[0]);
  }
  $('need-tags').value=tags.join(', ');
}
function rankDevices(nodes,cloud,control,project,scope,{values:[cpu,mem,disk,slots],tags},now) {
  const candidates=[];
  for(const n of nodes) {
    const m=n.metrics,id=n.node_id,remote=id.startsWith('orch-cloud-');
    if(!n.online || !(n.last_heartbeat_ms>0 && Math.abs(now-n.last_heartbeat_ms)<=90000) ||
       !n.workspaces?.some(w=>w.project_id===project) || (scope==='cloud'&&!remote) || (scope==='local'&&remote) ||
       (remote && !cloud.some(c=>c.node_id===id && c.joined && c.status==='ready')) ||
       control.some(c=>c.id===id && (c.intent || c.mode==='standby')) ||
       tags.some(tag=>!n.tags?.some(t=>t.toLowerCase()===tag.toLowerCase()))) continue;
    if(!m || ![m.free_mem_mib,m.free_disk_gib,m.max_concurrency,m.active_tasks].every(v=>Number.isSafeInteger(v)&&v>=0) ||
       !Number.isFinite(m.cpu_usage_pct) || m.cpu_usage_pct<0 || m.cpu_usage_pct>cpu || m.free_mem_mib<mem || m.free_disk_gib<disk) continue;
    const free=m.max_concurrency-m.active_tasks;
    if(free<slots) continue;
    const score=35*free/m.max_concurrency + .35*(100-m.cpu_usage_pct) +
      20*m.free_mem_mib/(8192+m.free_mem_mib) + 10*m.free_disk_gib/(32+m.free_disk_gib);
    candidates.push({n,score});
  }
  return candidates.sort((a,b)=>b.score-a.score || a.n.node_id.localeCompare(b.n.node_id))[0]?.n;
}
async function pickCapacity() {
  const project=val('task-proj'),scope=val('capacity-scope'),auth=state.auth,stamp=composerStamp(),rev=state.rev;
  if(!project) validation('请填写目标项目 ID，例如 build。');
  const need=requirements();
  const [nodes,data,control]=await Promise.all([request('/v1/nodes'),scope==='local'?{}:request('/v1/builds'),
    scope!=='local' && state.account?.cloudLaunch?cloudControl({action:'status'}):[]]);
  if(state.auth!==auth || state.rev!==rev || stamp!==composerStamp()) return;
  const chosen=rankDevices(nodes,data.cloud_nodes||[],control,project,scope,need,Date.now());
  if(!chosen) validation('没有满足项目和资源要求的在线设备，原选择未变。');
  state.nodes=nodes;
  ensureChoice('task-pinned-node',chosen.node_id); $('task-pinned-node').value=chosen.node_id;
  $('task-affinity').value='pin_local_only';
  changeKind();
  text('capacity-result',`${chosen.display_name} · ${chosen.metrics.free_mem_mib} MiB · ${chosen.metrics.free_disk_gib} GiB`);
}

function canReturnOutput(t) {
  const r=t.req,p=r.payload,a=p.args;
  return !!state.account?.cloudLaunch && r.pinned_node_id?.startsWith('orch-cloud-') && r.requires_approval &&
    r.project_id==='build' && p.kind==='build_test' && ['rustc','cc','gcc','g++','clang','clang++'].includes(p.command) &&
    a?.length>=3 && a.at(-2)==='-o' && a.indexOf('-o')===a.length-2 &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/.test(a.at(-1)) && !['failed','cancelled'].includes(t.state);
}
function outputControl(t) {
  const progress=state.outputs?.get(t.task_id);
  if(progress) return `<span>${esc(progress)}</span>`;
  const label=typeof showSaveFilePicker==='function'?'自动取回':'下载产物';
  return `<button type="button" class="n-button n-compact" data-action="output-save" data-id="${esc(t.task_id)}">${label} ${esc(t.req.payload.args.at(-1))}</button>`;
}
async function fetchOutput(call,receipt,current) {
  const {size,hash,parts}=receipt;
  if(!Number.isSafeInteger(size) || size<1 || size>16*1024*1024 || parts!==Math.ceil(size/(384*1024)) || !/^[a-f0-9]{64}$/.test(hash))
    throw Error('产物清单无效');
  const bytes=new Uint8Array(size);
  let off=0;
  for(let idx=0;idx<parts;idx++) {
    if(!current()) return;
    const {data}=await call('read',idx);
    const block=atob(data);
    if(block.length!==Math.min(384*1024,size-off)) throw Error('产物分块长度不符');
    for(let i=0;i<block.length;i++) bytes[off++]=block.charCodeAt(i);
  }
  const checksum=await crypto.subtle.digest('SHA-256',bytes);
  if(Array.from(new Uint8Array(checksum),b=>b.toString(16).padStart(2,'0')).join('')!==hash) throw Error('产物校验失败，未写入');
  return bytes;
}
async function selectOutput(id) {
  const t=state.detail,auth=state.auth,current=()=>auth===state.auth;
  if(!t || t.task_id!==id || !canReturnOutput(t)) return;
  const outputs=state.outputs??=new Map();
  if(outputs.has(id)) return;
  const name=t.req.payload.args.at(-1),node_id=t.req.pinned_node_id;
  const call=(action,idx)=>cloudControl({action,node_id,task:id,idx});
  try {
    outputs.set(id,'选择保存位置');
    const dest=typeof showSaveFilePicker==='function'?await showSaveFilePicker({suggestedName:name}):null;
    if(!current()) return;
    outputs.set(id,`等待回传 · ${dest?.name||name} · 请保持页面打开`);
    message('notice',outputs.get(id));
    const end=Date.now()+1800000;
    let info=await call('collect');
    if(current()) void refreshAll({poll:true});
    while(current() && info.pending && Date.now()<end) {
      await new Promise(resolve=>setTimeout(resolve,5000));
      if(!current()) return;
      info=await call('read');
    }
    if(!current()) return;
    if(info.pending || info.name!==name) throw Error('未收到对应产物，请检查设备前台终端');
    outputs.set(id,'正在校验产物');
    const data=await fetchOutput(call,info,current);
    if(!current()) return;
    if(!dest) {
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'}));
      a.download=name+'.bin';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
      outputs.delete(id);
      message('notice','SHA-256 已验证，已请求浏览器下载。');
      return;
    }
    const writer=await dest.createWritable();
    try {
      if(!current()) return await writer.abort();
      await writer.write(data);
      if(!current()) return await writer.abort();
      await writer.close();
    } catch(e) {await writer.abort().catch(()=>{});throw e;}
    outputs.set(id,`已取回 ${dest.name} · SHA-256 已验证`);
    if(current()) message('notice',outputs.get(id));
  } catch(e) {
    outputs.delete(id);
    if(current() && e.name!=='AbortError') message('notice',`产物未保存：${e.message}`,'error');
  } finally {if(current()) void refreshAll();}
}
