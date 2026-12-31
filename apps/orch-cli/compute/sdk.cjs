'use strict';
const {randomBytes}=require('node:crypto');
const {mkdir}=require('node:fs/promises');
const {resolve,join}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {isDeepStrictEqual:equal}=require('node:util');
const {computeCandidates,planCompute}=require('../../web/src/compute-plan.cjs');
const {projectCommand,distributeProject}=require('../../web/src/cloud-projects.js');
const {sha,check,taskId,connect,project,download,save}=require('./io.cjs');
const {describe,provider,snapshot,requirePower,powerController}=require('./lifecycle.cjs');

const hex=()=>randomBytes(16).toString('hex');
const identifier=/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const terminal=['succeeded','failed','cancelled'];
const evaluator=n=>n?.tags?.some(t=>t.startsWith('loom-eval-v1:'));
const managed=c=>c?.sync===2 && typeof c.session==='string' && /^[a-f0-9]{32}$/.test(c.session) && !evaluator(c.n);
const queued=inv=>inv.control.reduce((n,r)=>n+(r.outputs?.length||0),0);
const idPath=id=>{check(taskId(id),'无效任务编号');return '/v1/tasks/'+id;};
function checkTask(t,task) {
  const expected={target_kind:'direct_node',resource_leases:[],depends_on:[],required_os:null,...task};
  check(taskId(t?.task_id) && equal(t.req,expected) && !t.granted_leases?.length && !t.retry_count &&
    (!t.assigned_node_id || t.assigned_node_id===task.pinned_node_id),'任务回执与核准计划不一致');
}

async function readInventory(request) {
  const [nodes,builds,rows]=await Promise.all([request('/v1/nodes'),request('/v1/builds'),request('/v1/cloud-control',{action:'status'})]);
  return {nodes,cloud:builds.cloud_nodes,control:rows};
}

function createClient({origin,workspace,request,signal,direct,lifecycle}) {
  check(typeof request==='function' && typeof origin==='string' && /^[a-f0-9]{64}$/.test(workspace),'需要工作区和已认证传输');
  const control=body=>request('/v1/cloud-control',body);
  const inventory=()=>readInventory(request);
  const power=powerController({inventory,control,signal,lifecycle});
  // No wake, upload, approval or control secrets. Report paired hardware, not vendor presets.
  async function cloudStatus() {
    const inv=await inventory(),now=Date.now();
    const groups=['codex_cloud','antigravity_remote','muse_vm'].map(provider=>({provider,devices:[]}));
    const eligible=computeCandidates(inv,{project:'build',scope:'cloud',os:'linux',tags:['cpu','rustc']},now);
    for(const row of inv.cloud) {
      const id=row.node_id;
      const name=provider(id);
      if(!name) continue;
      const n=inv.nodes.find(n=>n.node_id===id);
      const live=n?.online===true && Number.isSafeInteger(n.last_heartbeat_ms) && Math.abs(now-n.last_heartbeat_ms)<=90000;
      const joined=live && row.joined===true && ['ready','busy'].includes(row.status);
      const role=evaluator(n)?'evaluator':'build';
      const candidate=eligible.find(c=>c.n.node_id===id);
      const status=!live?'offline':joined?row.status:['pending','low_disk','offline'].includes(row.status)?row.status:'unconfirmed';
      const rustProbeBlocker=!joined || status!=='ready'?status:role==='evaluator'?'evaluator':
        !n.tags?.some(t=>t.toLowerCase()==='rustc')?'rustc_missing':!candidate?'capacity_or_policy':
        !managed(candidate)?'launcher_session':queued(inv)>=8?'output_queue':null;
      const powerState=describe(n,row,inv.control.find(r=>r.id===id),lifecycle);
      groups.find(g=>g.provider===name).devices.push({node_id:id,status,joined,role,rustProbeReady:!rustProbeBlocker,rustProbeBlocker,lifecycle:powerState});
    }
    return groups;
  }
  async function prepare(dir,opts,approval,afterWake=false) {
    const {wake=false,sleepAfter=false,requireStandby=false}=opts;
    check(typeof wake==='boolean' && typeof sleepAfter==='boolean' && typeof requireStandby==='boolean' &&
      (!requireStandby || wake),'生命周期参数无效');
    if(wake || sleepAfter) requirePower(opts.pin,lifecycle);
    const {root,source}=await project(dir),[command,base]=await projectCommand(source);
    const {release=false,os='linux',arch,gpu=false,budget,pin,packages=[],bin}=opts;
    check(pin===undefined || (typeof pin==='string' && pin.trim().length>0),'固定设备编号不能为空');
    const cargo=command==='cargo',large=source.total>8388608;
    check(Array.isArray(packages) && packages.length<=4 && packages.every(p=>typeof p==='string' && identifier.test(p)) &&
      new Set(packages).size===packages.length && !(pin && packages.length>1),'分包需要 1–4 个不同包名和独立设备');
    check(cargo || (!packages.length && !bin),'只有 Cargo 支持指定包和二进制');
    check(!arch || ['x86_64','aarch64','x86','arm'].includes(arch),'架构无效');
    const names=packages.length?packages:[null];
    let binary=bin;
    if(cargo && !packages.length && !binary) {
      const parts=source.files.find(([p])=>p==='Cargo.toml')[1];
      check(parts.length<=4,'请使用 --bin 指定 Cargo 二进制名');
      const manifest=Buffer.concat(await Promise.all(parts.map(h=>source.blocks.get(h).read()))).toString();
      const section=manifest.split(/^\s*\[package\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
      binary=section?.match(/^\s*name\s*=\s*["']([\w-]+)["']\s*$/m)?.[1];
    }
    check(!cargo || (packages.length ? !bin : typeof binary==='string' && identifier.test(binary)),'请使用 --bin 指定 Cargo 二进制名，或用 --packages 指定同名包和二进制');
    const tags=[cargo?'rust':command==='g++'?'cxx':command,...(arch?['arch:'+arch]:[]),gpu?'gpu':'cpu'];
    const stream=source.format===3;
    const need={project:'build',scope:'cloud',os,tags,budget,pin,cheapest:budget!=null,duration:10};
    const inv=await inventory();
    check(queued(inv)+names.length<=8,'产物队列已满，请等待现有回传过期');
    // Reserve room for the spool and snapshot only during distribution. The
    // scheduler checks free disk again after the snapshot has consumed space.
    const admission=stream?{...need,values:[100,0,3,1]}:need;
    const powerState=wake || sleepAfter?snapshot(inv,pin):null;
    const standby=wake && powerState.state==='standby';
    if(requireStandby && !afterWake) check(standby,'验收须从原机待命开始，未分发');
    if(powerState) check(standby || powerState.state==='ready',`原节点不可用：${powerState.state}，未请求厂商恢复`);
    const candidates=computeCandidates(inv,admission,Date.now(),standby?'standby':'online');
    if(standby) for(const c of candidates) c.session=powerState.session;
    const matches=candidates.filter(c=>managed(c) &&
      inv.control.some(r=>r.id===c.n.node_id && (!cargo || r.extended) && (!large || r.large) && (!stream || r.stream))).slice(0,names.length);
    check(matches.length===names.length && new Set(matches.map(c=>c.n.node_id)).size===names.length,'在线设备不足，请检查架构、工具链、预算和启动器版本');
    matches.sort((a,b)=>a.n.node_id.localeCompare(b.n.node_id));
    const key=approval?.split('.')[0]??hex(),expires=approval?Number(approval.split('.')[1]):Date.now()+1800000;
    check(/^[a-f0-9]{32}$/.test(key) && Number.isSafeInteger(expires) && expires>Date.now() && expires<=Date.now()+1800000,'审批计划失效');
    const targets=matches.map(({n,session,price},i)=>{
      const pkg=names[i],name=cargo?(pkg||binary):'build-'+key;
      const args=cargo?[...base.slice(0,-1),'orch-out-'+key,'--bin',name,...(release?['--release']:[]),...(pkg?['--package',pkg]:[])]:
        [...base.slice(0,-2),...(release?[command==='rustc'?'-O':'-O2']:[]),'-o',name];
      const task=planCompute(inv,{...need,pin:n.node_id,wait:standby},{title:`${command} · ${name}`,command,args});
      return {node_id:n.node_id,session,cents:Number.isFinite(price)?price:null,name,task};
    });
    const plan={origin,workspace,root,key,expires,digest:source.digest,bytes:source.total,files:source.files.map(([p])=>p),budget:budget??null,targets};
    if(powerState) plan.lifecycle={wake,sleepAfter};
    if(requireStandby) plan.lifecycle.requireStandby=true;
    const fingerprint=`${key}.${expires}.${sha(JSON.stringify(plan))}`;
    check(!approval || approval===fingerprint,'源码、设备会话、估价或参数已变化，请重新核准');
    return {source,need,plan,approval:fingerprint,standby};
  }
  async function review(dir,opts={}) {
    const {plan,approval}=await prepare(dir,opts);
    return {...plan,targets:plan.targets.map(({session,...t})=>t),approval};
  }
  async function verify(plan,need) {
    const fresh=await inventory();
    for(const target of plan.targets) {
      const c=computeCandidates(fresh,{...need,pin:target.node_id},Date.now(),'wait')[0];
      check(managed(c) && c.session===target.session && (Number.isFinite(c.price)?c.price:null)===target.cents,'设备会话或估价已变化');
    }
    check(Date.now()<plan.expires,'审批计划已过期');
  }
  async function submit(plan,progress) {
    const {key,targets}=plan,multi=targets.length>1,kind=multi?'workflow':'task';
    const input=multi?{workflow_name:'Cargo · '+key,steps:targets.map(({task},i)=>({step_key:'pkg'+i,after_steps:[],task}))}:targets[0].task;
    const path=`/v1/${kind}-submissions`;
    progress({key,kind});
    let r;
    try {r=await request(path,{action:'submit',key,[kind]:input});}
    catch {
      try {r=await request(path,{action:'lookup',key});check(r.created===false,'未确认');}
      catch {throw Error(`提交未确认，勿重复提交，请核对 ${kind} ${key}`);}
    }
    check(r.key===key && typeof r.created==='boolean','提交编号不匹配');
    const w=r.workflow;
    if(multi) check(/^wf_s[a-f0-9]{32}$/.test(w?.workflow_id) && w.workflow_name===input.workflow_name &&
      w.tasks.length===targets.length && Object.keys(w.step_task_ids).length===targets.length,'工作流回执不匹配');
    const ids=targets.map(({task},i)=>{
      const t=multi?w.tasks.find(t=>t.task_id===w.step_task_ids['pkg'+i]):r.task;
      checkTask(t,task);
      check(multi?t.workflow_id===w.workflow_id && t.task_id.startsWith('task_w'):!t.workflow_id && t.task_id.startsWith('task_s'),'任务归属不匹配');
      return t.task_id;
    });
    check(new Set(ids).size===ids.length,'任务编号重复');progress({key,ids});return ids;
  }
  async function build(dir,opts={}) {
    const {approval,send=false,out='orch-artifacts',progress=()=>{}}=opts;
    check(opts.afterWake===undefined || (opts.wake && typeof opts.afterWake==='function'),'唤醒回调无效');
    check((typeof approval==='string' && approval.length>0) || send===true,'需要核准计划，或显式允许发送并等待人工审批');
    const prepared=await prepare(dir,opts,approval);
    const {plan,need,source}=prepared;
    const {key,targets}=plan,folder=resolve(out,key);
    await mkdir(resolve(out),{recursive:true,mode:0o700});await mkdir(folder,{mode:0o700});
    if(prepared.standby) {
      const wake=await power('warm',opts.pin,targets[0]);
      if(plan.lifecycle.requireStandby) check(wake.changed,'原节点已被其他操作唤醒，未分发');
      progress({...wake});
      if(opts.afterWake) await opts.afterWake(wake);
      signal?.throwIfAborted();
      // Re-run all admission checks against live capacity and the exact same plan.
      const live=await prepare(dir,opts,prepared.approval,true);
      check(!live.standby,'原节点已重新休眠，未分发');
    }
    const current=()=>!signal?.aborted && Date.now()<plan.expires;
    const receipts=await Promise.all(targets.map(t=>distributeProject(t,source,current,()=>{},control)));
    check(receipts.every(Boolean),'未取得全部设备回执');
    await verify(plan,need);
    const ids=await submit(plan,progress);
    const refs=ids.map((task,i)=>({task,node_id:targets[i].node_id}));
    const registrations=await Promise.all(refs.map(ref=>control({action:'collect',...ref})));
    check(registrations.every(r=>r?.pending===true || r?.hash),'产物登记未确认，请核对原任务');
    if(approval) {
      const pending=await Promise.all(ids.map(id=>request(idPath(id))));
      pending.forEach((t,i)=>{
        checkTask(t,targets[i].task);
        check(t.task_id===ids[i] && t.state==='awaiting_approval','审批状态已变化，请核对原任务');
      });
      await verify(plan,need);
      await Promise.all(ids.map(async id=>{
        const t=await request(idPath(id)+'/approve',{approved:true});
        check(t.task_id===id && t.state!=='awaiting_approval','审批未确认，请核对原任务');
      }));
    }
    const report=await results({key,folder,refs,targets,receipts,digest:plan.digest});
    if(plan.lifecycle?.sleepAfter) {
      if(!report.ok) report.lifecycle={state:'skipped',reason:'编译或回传未确认，请核对原任务'};
      else {
        try {report.lifecycle=await power('sleep',opts.pin,targets[0]);}
        catch(e) {report.lifecycle={state:'unconfirmed',reason:e.message};}
      }
      await save(join(folder,'lifecycle.json'),JSON.stringify(report.lifecycle,null,2)+'\n');
    }
    return report;
  }
  // Resume only the result side. Never submit, approve or enqueue a new upload.
  async function fetchResults(ids,{out='orch-artifacts'}={}) {
    check(Array.isArray(ids) && ids.length>=1 && ids.length<=8 && ids.every(taskId) && new Set(ids).size===ids.length,'需要 1–8 个不同的任务编号');
    const rows=await control({action:'status'});
    const targets=ids.map(id=>{
      const node=rows.find(r=>r.outputs?.some(o=>o.task===id));
      const output=node?.outputs.find(o=>o.task===id);
      check(node?.id?.startsWith('orch-cloud-') && output && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/.test(output.name),'未登记回传或产物已过期');
      return {node_id:node.id,name:output.name};
    });
    const refs=ids.map((task,i)=>({task,node_id:targets[i].node_id}));
    const key=hex(),folder=resolve(out,key);
    await mkdir(resolve(out),{recursive:true,mode:0o700});await mkdir(folder,{mode:0o700});
    return results({key,folder,refs,targets});
  }
  async function results({key,folder,refs,targets,receipts,digest}) {
    const completed=[];
    const jobs=await Promise.allSettled(refs.map(async(ref,i)=>{
      const {task:id,node_id}=ref,path=idPath(id),{name,task}=targets[i];
      const end=Date.now()+1200000;
      while(Date.now()<end) {
        signal?.throwIfAborted();
        const t=await request(path);
        if(task) checkTask(t,task);
        check(t.task_id===id && t.req?.pinned_node_id===node_id && t.req.requires_approval &&
          t.req.payload?.kind==='build_test' && t.req.project_id==='build','任务编号或归属不一致');
        if(terminal.includes(t.state)) {
          check(Number.isSafeInteger(t.created_at_ms) && Number.isSafeInteger(t.updated_at_ms) && t.updated_at_ms>=t.created_at_ms,'任务时间无效');
          const info={id,node_id,state:t.state,exit_code:t.exit_code,elapsed_ms:t.updated_at_ms-t.created_at_ms,sent:receipts?.[i].sent};
          let artifact;
          if(t.state==='succeeded') {
            check(t.assigned_node_id===node_id && t.exit_code===0,'设备或退出码不匹配');
            // Keep the verified execution receipt even if fetching the artifact or logs fails.
            completed[i]={task_state:t.state,exit_code:t.exit_code,elapsed_ms:info.elapsed_ms,sent:info.sent};
            const meta=await control({action:'read',...ref});
            if(meta.pending===true) {await delay(1500,null,{signal});continue;}
            artifact=await download(control,ref,name,meta);
            Object.assign(info,{name,bytes:meta.size,sha256:meta.hash,file:id+'.bin'});
          }
          const logs=await request(path+'/events?after_seq=0&limit=64&tail=1');
          check(Array.isArray(logs) && logs.length<=64 && logs.every(e=>e.task_id===id && typeof e.message==='string'),'任务日志不匹配');
          await save(join(folder,id+'.events.json'),JSON.stringify(logs));
          if(artifact) await save(join(folder,info.file),artifact);
          return info;
        }
        await delay(1500,null,{signal});
      }
      throw Error('等待超时，任务可能仍在执行');
    }));
    const tasks=jobs.map((job,i)=>job.status==='fulfilled'?job.value:{id:refs[i].task,node_id:targets[i].node_id,
      state:'unconfirmed',...completed[i],error:job.reason.message});
    const report={key,folder,digest,tasks,ok:tasks.every(t=>t.state==='succeeded')};
    await save(join(folder,'report.json'),JSON.stringify(report,null,2)+'\n');return report;
  }
  // Use the existing checkout only: no implicit transfer, auto-approval or
  // output registration on machines that do not advertise a receiver.
  async function workspaceBuild(project,{pin,release=false,send=false,progress=()=>{}}={}) {
    check(direct!==false,'请在网页 CLI 授权时勾选直连设备与项目');
    check(typeof project==='string' && /^[\w.-]{1,128}$/.test(project),'需要工作区项目编号');
    check(typeof pin==='string' && pin && typeof release==='boolean' && typeof send==='boolean','请使用 --pin 指定已配对设备');
    const inv=await inventory();
    const task=planCompute(inv,{project,pin},{title:'Cargo · '+project,command:'cargo',args:['build','--frozen',...(release?['--release']:[])]});
    if(!send) return {origin,workspace,task};
    const key=hex();progress({key,kind:'task'});
    let r;
    try {r=await request('/v1/task-submissions',{action:'submit',key,task});}
    catch {throw Error(`提交未确认，勿重复提交，请核对 task ${key}`);}
    check(r.created===true && r.key===key && r.task?.state==='awaiting_approval','请在网页核对提交状态');
    checkTask(r.task,task);
    return {key,id:r.task.task_id,state:r.task.state,url:origin+'/#task/'+r.task.task_id};
  }
  return {review,build,fetchResults,workspaceBuild,cloudStatus,power:(action,pin)=>power(action,pin)};
}
module.exports={connect,createClient,computeCandidates,planCompute,readInventory};
