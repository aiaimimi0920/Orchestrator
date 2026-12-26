function applyComputePreset() {
  const preset=val('compute-preset');
  if(preset!=='custom') {
    const python=preset==='python';
    if(python) clearProject();
    $('task-cmd').value=python?'python3':'cargo';
    const args=$('task-args').value.split('\n');
    $('task-args').value=python?'main.py':state.staged && args.includes('--manifest-path')?
      [preset,...args.slice(1)].join('\n'):`${preset}\n--frozen`;
  }
  changeKind();
}

async function trackTransfer(run) {
  const auth=state.auth,rev=state.rev;
  try {await run();}
  finally {
    if(auth===state.auth && rev===state.rev && /^(上传分块|等待设备校验|并行分发)/.test($('project-result').textContent))
      text('project-result','');
  }
}

function parallelPackages(raw) {
  const names=raw.split(/[,，]/).map(s=>s.trim());
  if(names.length<2 || names.length>4 || new Set(names).size!==names.length || names.some(s=>!/^\w[\w-]{0,63}$/.test(s)))
    validation('请填写 2 至 4 个不同的 Cargo 包名。');
  return names;
}

async function parallelProject() {
  if(state.pendingSubmission || state.clone || !val('task-title') || val('task-kind')!=='build_test' || val('task-proj')!=='build' ||
      $('cloud-project').hidden) validation('请使用新草稿，填写任务标题并选择云端 build 工程。');
  const names=parallelPackages(val('parallel-packages')),title=val('task-title');
  const auth=state.auth,rev=state.rev,stamp=composerStamp(),selection=Array.from($('project-files').files);
  const current=()=>auth===state.auth && rev===state.rev && stamp===composerStamp() &&
    selection.length===$('project-files').files.length && selection.every((f,i)=>$('project-files').files[i]===f);
  const pin=val('task-pinned-node'),need={...requirements(),project:'build',scope:'cloud',budget:estimate('max-cents'),cheapest:$('cost-first').checked};
  const source=await sourceManifest(selection,true),[command,args]=await projectCommand(source);
  if(!current()) return;
  if(command!=='cargo') validation('并行构建需要 Cargo 工作区。');
  if(val('compute-preset')==='test') args[0]='test';
  const inventory=await computeInventory('cloud');
  if(!current()) return;
  const candidates=computeCandidates(inventory,need).filter(c=>c.session && c.sync===2);
  if(pin) {
    const index=candidates.findIndex(c=>c.n.node_id===pin);
    if(index<0) validation('指定设备暂不可用或启动器需要升级。');
    candidates.unshift(...candidates.splice(index,1));
  }
  const targets=candidates.slice(0,names.length).map(c=>({node_id:c.n.node_id,session:c.session}));
  if(new Set(targets.map(t=>t.node_id)).size!==names.length) validation(`需要 ${names.length} 台符合条件且支持分块的在线设备。`);
  const detail=targets.map((t,i)=>`${names[i]} → ${t.node_id}`).join('\n');
  const summary=`cargo ${args[0]} --frozen · 每台 ${source.files.length} 个文件（${source.total} B），跳过 ${selection.length-source.files.length} 个。仅发送非敏感源码，逐项审批。\n${detail}\n${source.files.map(([p])=>p).join('、')}`;
  if(!await confirmAction('确认并行分发',summary) || !current()) return;
  let stopped=false,completed=0;
  const active=()=>!stopped && current();
  const results=await Promise.allSettled(targets.map(async target=>{
    try {
      const result=await distributeProject(target,source,active,()=>text('project-result',`并行分发 ${completed}/${names.length}`));
      if(result) completed++;
    } catch(e) {stopped=true;throw e;}
  }));
  if(!current()) return;
  const failure=results.find(r=>r.status==='rejected');
  if(failure) throw failure.reason;
  if(completed!==names.length) validation('设备回执不全，未创建工作流。');
  const fresh=await computeInventory('cloud');
  if(!current()) return;
  const steps=targets.map(({node_id,session},i)=>{
    if(!fresh.control.some(c=>c.id===node_id && c.session===session && c.sync===2)) validation('设备环境已变化，请重新分发。');
    const task=planCompute(fresh,{...need,pin:node_id,wait:$('wait-capacity').checked},
      {title:`${title} · ${names[i]}`,command,args:[...args,'--package',names[i]]});
    return {step_key:'pkg'+(i+1),after_steps:[],task};
  });
  await startSubmission({workflow_name:title,steps},'workflow');
}

function finishParallel(r,created,rev,pending) {
  const expected=pending.signature && JSON.parse(pending.signature),tasks=r?.tasks;
  const mismatch=()=>{throw Error('并行工作流回执不完整或不匹配');};
  if(!validId(r?.workflow_id) || !validId(r.workflow_name) || !Array.isArray(tasks) || tasks.length<2 || tasks.length>4 ||
      Object.keys(r.step_task_ids||{}).length!==tasks.length || new Set(tasks.map(t=>t?.task_id)).size!==tasks.length ||
      (expected && (expected.workflow_name!==r.workflow_name || expected.steps.length!==tasks.length))) mismatch();
  const pins=new Set();
  for(let i=0;i<tasks.length;i++) {
    const key='pkg'+(i+1),t=tasks.find(t=>t?.task_id===r.step_task_ids[key]),req=t?.req,p=req?.payload;
    const step=expected?.steps[i];
    if(!validSubmission(t) || t.workflow_id!==r.workflow_id || req?.depends_on?.length!==0 || !req.requires_approval ||
       req.project_id!=='build' || !req.pinned_node_id?.startsWith('orch-cloud-') || pins.has(req.pinned_node_id) ||
       p?.kind!=='build_test' || p.command!=='cargo' || !Array.isArray(p.args) || p.args.at(-2)!=='--package' ||
       (step && (step.step_key!==key || step.task.pinned_node_id!==req.pinned_node_id || step.task.title!==req.title ||
         JSON.stringify(step.task.payload.args)!==JSON.stringify(p.args)))) mismatch();
    pins.add(req.pinned_node_id);
  }
  trackSubmission(null);
  message('notice',`${created?'已创建':'已核对'}并行工作流 ${r.workflow_id} · ${tasks.length} 个包`);
  if(pending.draft && pending.draft!==composerStamp()) return;
  if(pending.draft) resetComposer();
  if(rev===state.rev) {state.filter='all';state.offset=0;state.query='';$('task-search').value='';location.hash=taskLink(r.step_task_ids.pkg1);}
}
