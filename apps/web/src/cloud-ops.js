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
  if(capacityInputs.some(val) || $('wait-capacity').checked) tags.push('orch:capacity:'+values.join(':'));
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
function rankDevices(nodes,cloud,control,project,scope,need,now,mode='online') {
  return computeCandidates({nodes,cloud,control},{project,scope,...need},now,mode)[0]?.n;
}
function estimate(id) {
  const value=val(id);
  if($(id).validity?.badInput || (value && (!/^\d+$/.test(value) || Number(value)>1000000))) validation('请输入 0 至 1000000 的整数或留空。');
  return value?Number(value):null;
}
async function computeInventory(scope) {
  const [nodes,data,control]=await Promise.all([request('/v1/nodes'),scope==='local'?{}:request('/v1/builds'),
    scope!=='local' && state.account?.cloudLaunch?cloudControl({action:'status'}):[]]);
  return {nodes,cloud:data.cloud_nodes||[],control};
}
async function pickCapacity(respectPin=false,allowQueue=false) {
  const project=val('task-proj'),scope=val('capacity-scope'),auth=state.auth,stamp=composerStamp(),rev=state.rev;
  if(!project) validation('请填写目标项目 ID，例如 build。');
  const need={...requirements(),duration:Math.max(1,Math.ceil((state.clone?.timeout_secs??600)/60)),
    budget:estimate('max-cents'),cheapest:$('cost-first').checked};
  const current=()=>state.auth===auth && state.rev===rev && stamp===composerStamp();
  let pin=respectPin?val('task-pinned-node'):'',nodes,cloud,control;
  const load=async()=>{
    ({nodes,cloud,control}=await computeInventory(scope));
    return current();
  };
  const rank=mode=>rankDevices(nodes,cloud,control,project,scope,{...need,pin},Date.now(),mode);
  if(!await load()) return;
  let chosen=rank('online');
  if(!chosen && $('allow-wake').checked) {
    const warm=rank('standby'),target=warm || (pin && rank('offline'));
    if(target) {
      pin=target.node_id;
      if(!warm && (!await confirmAction('恢复指定设备',`请求恢复 ${target.display_name}，服务商可能计费。`) || !current())) return;
      const result=await cloudControl({action:warm?'warm':'wake',node_id:pin});
      if(!current()) return;
      if(!result.accepted) validation('未确认唤醒请求，请核对设备状态。');
      text('capacity-result',`等待 ${target.display_name} 回连…`);
      const end=Date.now()+(warm?45000:120000);
      try {
        while(Date.now()<end) {
          await new Promise(resolve=>setTimeout(resolve,1500));
          if(!current() || !await load()) return;
          const ctl=control.find(c=>c.id===pin);
          if(!ctl || ctl.recovering || ['reclaimed','reauth'].includes(ctl.mode)) break;
          if(ctl.mode==='active' && (chosen=rank('online'))) break;
        }
      } finally {
        if(auth===state.auth) text('capacity-result','');
      }
      if(!chosen) validation('指定设备未就绪，请在计算单元池核对连接与资源。');
    }
  }
  if(!chosen && allowQueue) chosen=rank('wait');
  if(!chosen) validation('没有满足项目、资源和估值的在线设备，请核对条件或恢复原设备。');
  state.nodes=nodes;
  ensureChoice('task-pinned-node',chosen.node_id); $('task-pinned-node').value=chosen.node_id;
  $('task-affinity').value='pin_local_only';
  changeKind();
  text('capacity-result',`${chosen.display_name} · ${chosen.metrics.free_mem_mib} MiB · ${chosen.metrics.free_disk_gib} GiB`);
  const ctl=control.find(c=>c.id===chosen.node_id);
  return {node_id:chosen.node_id,session:ctl?.session,sync:ctl?.sync};
}

function cloudDetails(c) {
  const outputs=(c.outputs||[]).map(o=>`<p><a href="${esc(taskLink(o.task))}">${esc(o.name)}</a> · ${{ready:'可取回',pending:'待回传',failed:'回传失败'}[o.state]}${o.size?` · ${o.size} B`:''} · ${esc(dateTime(o.expires))} 到期${o.hash?`<br><code>SHA-256 ${esc(o.hash)}</code>`:''}</p>`).join('');
  return `<div class="n-row"><button type="button" class="n-button n-compact" data-action="pool-price" data-id="${esc(c.id)}">调度估值</button>
    ${c.cents==null?'单价未知':`${c.cents} 美分/小时`} · ${c.minutes==null?'额度未知':`剩余 ${c.minutes} 分钟`}${c.priced?' · '+esc(dateTime(c.priced)):''}</div>${outputs}`;
}
function priceAction(b,action,id) {
  const dialog=$('price-dialog');
  if(action==='pool-price-cancel') return dialog.close();
  if(action==='pool-price-save' && dialog.open) return guarded(b,async()=>{
    const auth=state.auth;
    await cloudControl({action:'price',node_id:dialog.dataset.id,cents:estimate('unit-cents'),minutes:estimate('unit-minutes')});
    if(auth===state.auth) dialog.close();
  });
  const row=state.builds?.control?.find(c=>c.id===id);
  if(!row) return;
  dialog.dataset.id=id; text('price-title','调度估值 · '+id.split('-').at(-1)); message('price-error');
  $('unit-cents').value=row.cents??''; $('unit-minutes').value=row.minutes??'';
  dialog.showModal();
}

function outputLeaf({command,args:a}) {
  if(!Array.isArray(a) || !a.every(s=>typeof s==='string')) return null;
  if(command==='cargo') {
    const rest=a.slice(a[8]==='--release'?9:8);
    if(a[0]==='build' && a[1]==='--frozen' && a[2]==='--manifest-path' && /^orch-src-[a-f0-9]{64}\/Cargo\.toml$/.test(a[3]) &&
        a[4]==='--target-dir' && /^orch-out-[a-f0-9]{32}$/.test(a[5]) && a[6]==='--bin' && /^[\w][\w-]{0,63}$/.test(a[7]??'') &&
        (!rest.length || (rest.length===2 && rest[0]==='--package' && /^[\w][\w-]{0,63}$/.test(rest[1])))) return a[7];
    return null;
  }
  return ['rustc','cc','gcc','g++','clang','clang++'].includes(command) && a.length>=3 && a.at(-2)==='-o' &&
    a.indexOf('-o')===a.length-2 && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/.test(a.at(-1)) ? a.at(-1) : null;
}
const isBundleTag=tag=>tag.toLowerCase()==='loom-bundle-v1';
const isOutputTag=tag=>isBundleTag(tag)||tag.toLowerCase()==='loom-output-v1';
const supportsLoomOutput=(id,tag='loom-output-v1')=>state.mode==='naccount' && id.startsWith('orch-loom-') &&
  state.nodes.some(n=>n.node_id===id && n.tags?.includes('loom-managed-v1') && n.tags.includes(tag));
function syncLoomOutput() {
  const id=val('task-pinned-node');
  for(const key of ['loom-output','loom-bundle']) {
    const box=$(key);
    if(val('task-kind')!=='build_test' || !id.startsWith('orch-loom-') || (box.dataset.node && box.dataset.node!==id)) box.checked=false;
    box.dataset.node=id;
    // Preserve the explicit choice when a node disappears mid-draft.
    show(key+'-field',val('task-kind')==='build_test' && (box.checked || supportsLoomOutput(id,key+'-v1')));
  }
}
const loomReturnName=r=>r.required_tags?.some(isBundleTag)?'orch-out.zip':loomLeaf(r.payload);
function loomLeaf(p) {
  const command=p.command.split(/[\\/]/).at(-1).replace(/\.exe$/,'');
  return command!=='cargo' && outputLeaf({...p,command});
}
const loomOutput=body=>request('/v1/loom-outputs',{method:'POST',body});
function canReturnOutput(t) {
  const r=t.req,p=r.payload;
  if(r.pinned_node_id?.startsWith('orch-loom-')) return state.mode==='naccount' && t.state==='succeeded' &&
    r.requires_approval && p.kind==='build_test' && !!r.required_tags?.some(isOutputTag) && !!loomReturnName(r);
  return !!state.account?.cloudLaunch && r.pinned_node_id?.startsWith('orch-cloud-') && r.requires_approval &&
    r.project_id==='build' && p.kind==='build_test' && !!outputLeaf(p) && !['failed','cancelled'].includes(t.state);
}
function outputControl(t) {
  const progress=state.outputs?.get(t.task_id);
  if(progress) return `<span>${esc(progress)}</span>`;
  if(t.req.pinned_node_id.startsWith('orch-loom-')) return `<button type="button" class="n-button n-compact" data-action="output-save" data-id="${esc(t.task_id)}">下载 ${esc(loomReturnName(t.req))}</button>`;
  const label=typeof showSaveFilePicker==='function'?'自动取回':'下载产物';
  return `<button type="button" class="n-button n-compact" data-action="output-collect" data-id="${esc(t.task_id)}">后台回传</button>
    <button type="button" class="n-button n-compact" data-action="output-save" data-id="${esc(t.task_id)}">${label} ${esc(outputLeaf(t.req.payload))}</button>`;
}
async function registerOutput(id) {
  const t=state.detail,auth=state.auth;
  if(t?.task_id!==id || !canReturnOutput(t) || t.req.pinned_node_id.startsWith('orch-loom-')) return;
  const result=await cloudControl({action:'collect',node_id:t.req.pinned_node_id,task:id});
  if(auth===state.auth) message('notice',result.pending?'已登记后台回传，可在计算单元详情查看进度。':'产物已就绪，可直接取回。');
}
async function fetchOutput(call,receipt,current,bundle=false) {
  const {size,hash,parts}=receipt;
  if(!Number.isSafeInteger(size) || size<1 || size>(bundle?64:16)*1024*1024 || parts!==Math.ceil(size/(384*1024)) || !/^[a-f0-9]{64}$/.test(hash))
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
async function selectOutput(id,record) {
  const t=state.detail,auth=state.auth,current=()=>auth===state.auth;
  if(!record && (!t || t.task_id!==id || !canReturnOutput(t))) return;
  const outputs=state.outputs??=new Map();
  if(outputs.has(id)) return;
  const node_id=record?record.node:t.req.pinned_node_id,loom=node_id.startsWith('orch-loom-');
  const name=record?record.name:loom?loomReturnName(t.req):outputLeaf(t.req.payload);
  const call=(action,idx)=>(loom?loomOutput:cloudControl)({action,node_id,task:id,idx});
  try {
    outputs.set(id,'选择保存位置');
    const dest=typeof showSaveFilePicker==='function'?await showSaveFilePicker({suggestedName:name}):null;
    if(!current()) return;
    outputs.set(id,`等待回传 · ${dest?.name||name} · 请保持页面打开`);
    message('notice',outputs.get(id));
    const end=Date.now()+1800000;
    let info=await call(record||loom?'read':'collect');
    if(record && (info.hash!==record.hash || info.size!==record.size || info.pending)) throw Error('回传已变更，请刷新后重试');
    if(current()) void refreshAll({poll:true});
    while(current() && info.pending && Date.now()<end) {
      await new Promise(resolve=>setTimeout(resolve,5000));
      if(!current()) return;
      info=await call('read');
    }
    if(!current()) return;
    if(info.pending || info.name!==name) throw Error('未收到对应产物，请检查设备前台终端');
    outputs.set(id,'正在校验产物');
    const data=await fetchOutput(call,info,current,loom && name==='orch-out.zip');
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
    outputs.delete(id);
    if(current()) message('notice',`已取回 ${dest.name} · SHA-256 已验证`);
  } catch(e) {
    outputs.delete(id);
    if(current() && e.name!=='AbortError') message('notice',`产物未保存：${e.message}`,'error');
  } finally {if(current()) void refreshAll();}
}

async function refreshArtifacts(current) {
  const offset=state.artifactOffset||0,q=state.artifactQuery||'';
  const [result,nodes,local]=await Promise.all([
    request(`/v1/task-inbox?${new URLSearchParams({view:'compute',q,offset})}`),
    state.account?.cloudLaunch?cloudControl({action:'status'}):[],
    state.mode==='naccount'?loomOutput({action:'status'}):[],
  ]);
  if(!current()) return;
  if(offset && !result.tasks.length) {state.artifactOffset=0;return refreshArtifacts(current);}
  const rows=[...nodes,...local].flatMap(n=>n.outputs.map(o=>({...o,node:n.id}))).sort((a,b)=>a.expires-b.expires);
  state.artifacts=new Map(rows.map(o=>[o.task,o]));
  const link=id=>`<a href="${esc(taskLink(id))}">任务日志</a>`;
  const deviceName=id=>`<small title="${esc(id)}">${esc(id)}</small>`;
  const active=rows.map(o=>`<div class="artifact-line">
    <div><strong>${esc(o.name)}</strong>${deviceName(o.node)}</div>
    <div>${{ready:'可取回',pending:'待回传',failed:'回传失败'}[o.state]}${o.size?` · ${esc(o.size)} B`:''}
      <small>${esc(dateTime(o.expires))} 到期</small></div>
    <div class="pool-actions">${link(o.task)}${o.state==='ready'?`<button class="n-button n-compact" data-action="artifact-save" data-id="${esc(o.task)}">下载</button>`:''}</div>
    ${o.hash?`<code>SHA-256 ${esc(o.hash)}</code>`:''}</div>`).join('');
  show('artifact-live',!!active);
  html('artifact-live',active?`<strong>产物回传 · ${rows.length}</strong><div class="pool-table">${active}</div>`:'');
  const history=result.tasks.map(t=>{
    const ended=['succeeded','failed','cancelled'].includes(t.state);
    const elapsed=ended && t.updated>=t.created?` · 含排队 ${((t.updated-t.created)/1000).toFixed(1)} s`:'';
    return `<div class="artifact-line"><div><strong>${esc(t.title||t.id)}</strong>${deviceName(t.node||t.pinned||'未分配设备')}</div>
      <div><span class="pill ${tone(t.state)}">${esc(labels[t.state]||t.state)}</span>${Number.isInteger(t.exit_code)?` · 退出码 ${t.exit_code}`:''}
      <small>${esc(dateTime(t.created))}${elapsed}</small></div><div class="pool-actions">${link(t.id)}</div></div>`;
  }).join('');
  html('artifact-history',history||'<div class="empty">暂无匹配的计算任务</div>');
  show('artifact-pager',!!offset||result.more);text('artifact-page',`第 ${1+offset/30} 页`);
  $('artifact-prev').disabled=!offset; $('artifact-next').disabled=!result.more;
}
