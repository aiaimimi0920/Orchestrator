// Stateless submitter: no scheduler process, native messaging or browser.
'use strict';
const {join}=require('node:path');
const {randomBytes}=require('node:crypto');
const {isDeepStrictEqual:equal}=require('node:util');
const {check,sha,project,taskId,download,save}=require('./io.cjs');
const {provider}=require('./lifecycle.cjs');
const {readInventory}=require('./sdk.cjs');
const path='/v1/cloud-control';

async function submit({origin,workspace,request},node_id,dir=join(__dirname,'probe'),approval) {
  check(provider(node_id),'需要完整原机编号');
  const inv=await readInventory(request),n=inv.nodes.find(n=>n.node_id===node_id),r=inv.control.find(r=>r.id===node_id);
  check(n?.online===false && r?.mode==='offline' && !r.intent && !r.recovering &&
    /^[a-f0-9]{64}$/.test(r.resident) && Number.isSafeInteger(n.last_heartbeat_ms) && n.last_heartbeat_ms>0 &&
    (r.minutes==null || r.minutes>=10) && n.os==='linux' && n.workspaces.some(w=>w.project_id==='build') &&
    ['rustc','arch:x86_64','cpu'].every(tag=>n.tags.includes(tag)),'原机未离线就绪或没有有效驻留代理，未提交');
  const {source}=await project(dir),files=[];
  check(source.total<=262144 && source.files.length<=64 && source.files.some(([name])=>name==='main.rs'),'需要含 main.rs 的小型 Rust 工程');
  for(const [name,parts] of source.files) files.push([name,Buffer.concat(await Promise.all(parts.map(h=>source.blocks.get(h).read()))).toString('base64')]);
  const digest=sha(JSON.stringify(files)),key=approval?.split('.')[0]??randomBytes(16).toString('hex');
  const deadline=approval?Number(approval.split('.')[1]):Date.now()+240000;
  check(/^[0-9a-f]{32}$/.test(key) && Number.isSafeInteger(deadline) && deadline>Date.now() && deadline<=Date.now()+240000,'计划已失效');
  const task={title:'rustc · build-'+key,project_id:'build',timeout_secs:600,affinity:'pin_local_only',pinned_node_id:node_id,
    requires_approval:true,max_retries:0,retry_on_disconnect:false,required_os:'linux',required_tags:['rustc','arch:x86_64','cpu','orch:capacity:100:0:1:1'],
    payload:{kind:'build_test',command:'rustc',args:[`orch-src-${digest}/main.rs`,`-Cincremental=orch-inc-${digest}`,'-O','-o','build-'+key],env:{}}};
  const binding={node_id,baseline:n.last_heartbeat_ms,cents:r.cents??null,digest,identity:r.resident,deadline};
  const plan={origin,workspace,...binding,task,files:files.map(([name])=>name),bytes:source.total};
  const fingerprint=`${key}.${deadline}.${sha(JSON.stringify(plan))}`;
  if(approval===undefined) return {...plan,approval:fingerprint};
  check(approval===fingerprint,'原机、源码、价格或计划已变更');
  let result;
  try {result=await request('/v1/task-submissions',{action:'submit',key,task});}
  catch {throw Error(`提交未确认，请核对 ${key}，勿重新提交`);}
  const id=result.task?.task_id;
  check(result.key===key && result.created===true && taskId(id) && result.task.state==='awaiting_approval' &&
    equal(result.task.req,{...task,target_kind:'direct_node',resource_leases:[],depends_on:[]}),`请核对原审批 ${key}，未调度`);
  // The submitter can be ahead of the Hub. Its approved deadline is an
  // upper bound, not permission to exceed four minutes on the Hub clock.
  const created=result.task.created_at_ms;
  check(Number.isSafeInteger(created) && created>0 && created<deadline && deadline>Date.now(),
    `请核对 ${id}，任务时间无效或计划已过期，未调度`);
  const until=Math.min(deadline,created+240000);
  try {
    const row=await request(path,{...binding,deadline:until,action:'schedule',approved:true,task:id,files});
    check(row.task===id && row.digest===digest && row.node_id===node_id && row.deadline===until,'调度回执不一致');
    return row;
  } catch(e) {throw Error(`请核对 ${id}，勿重新提交：${e.message}`);}
}

async function status({request},node_id,task,out) {
  check(provider(node_id) && taskId(task),'需要原机及任务编号');
  const control=v=>request(path,v),ref={node_id,task};
  const row=await control({...ref,action:'demand_status'});
  check(row.node_id===node_id && row.task===task,'调度回执不一致');
  if(out) {
    check(row.state==='succeeded' && row.second_ms>row.first_ms && row.first_ms>row.baseline,'尚未确认恢复、编译、回传和退出');
    const t=await request('/v1/tasks/'+task),meta=await control({...ref,action:'read'});
    check(t.task_id===task && t.state==='succeeded' && t.assigned_node_id===node_id && t.exit_code===0 &&
      t.req.payload.args[0]===`orch-src-${row.digest}/main.rs`,'原任务未成功');
    const data=await download(control,ref,t.req.payload.args.at(-1),meta);
    await save(out,data);
    return {...row,bytes:data.length,sha256:sha(data)};
  }
  return row;
}
module.exports={submit,status};
if(require.main===module) (async()=>{
  const [op,id,arg,extra]=process.argv.slice(2);
  check(['plan','submit','status'].includes(op) && (op!=='submit' || extra),'plan NODE [DIR] | submit NODE DIR APPROVAL | status NODE TASK [OUT]');
  const transport=await require('./scheduler.cjs').transport();
  console.log(JSON.stringify(await (op==='status'?status(transport,id,arg,extra):submit(transport,id,arg,op==='plan'?undefined:extra)),null,2));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
