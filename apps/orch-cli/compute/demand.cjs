'use strict';

const {join}=require('node:path');
const {readFile}=require('node:fs/promises');
const {isDeepStrictEqual:equal}=require('node:util');
const {check,sha}=require('./io.cjs');
const {provider}=require('./lifecycle.cjs');
const sessions=require('./session-resume.cjs');
const {sessionDispatch}=require('./session-host.cjs');

function options(opts) {
  check(opts && Object.keys(opts).every(k=>['pin','release','arch','os','budget','bin'].includes(k)),'不支持的按需参数');
  const {pin,release=false,arch='x86_64',os='linux',budget,bin}=opts;
  check(provider(pin) && typeof release==='boolean' && arch==='x86_64' && os==='linux' &&
    (budget===undefined || (Number.isSafeInteger(budget) && budget>=0)) &&
    (bin===undefined || (typeof bin==='string' && /^[\w-]{1,64}$/.test(bin))),'按需编译需要单一已绑定的 Linux x86_64 云机');
  return {pin,release,arch,os,budget,bin};
}

// Bind the immutable parts before waking. The live launcher cannot be known yet;
// it must later be the exact one that supplied the two recovery heartbeats.
function planner(transport,{prepare,build,fetchResults},host) {
  async function reviewDemand(dir,opts,approval) {
    const config=options(opts);
    let ticket={preview:true};
    if(approval!==undefined) {
      check(typeof approval==='string' && /^[a-f0-9]{32}\.\d{13}\.[a-f0-9]{64}$/.test(approval),'按需计划格式无效');
      const [key,expires]=approval.split('.');
      ticket={...ticket,key,expires:Number(expires)};
    }
    const {b,dir:store}=await sessions.binding(transport,config.pin);
    const preview=await prepare(dir,config,undefined,false,ticket);
    if(preview.state==='offline') await sessions.checkUnclaimed(store,transport,config.pin,preview.heartbeat);
    const plan={kind:'original-session-v1',...preview,identity:sha(JSON.stringify(b)),provider:b.provider,
      sessionHash:sha(b.url),timeoutSecs:600,maxRetries:0,retryOnDisconnect:false};
    const fingerprint=`${plan.key}.${plan.expires}.${sha(JSON.stringify(plan))}`;
    check(approval===undefined || fingerprint===approval,'按需计划、源码、设备或离线基线已变化');
    return {...plan,approval:fingerprint};
  }

  async function buildDemand(dir,opts,{approval,out,progress=()=>{}}) {
    check(typeof approval==='string' && typeof out==='string' && out,'需要已核准的按需计划与输出目录');
    const config=options(opts),{pin}=config;
    const plan=await reviewDemand(dir,config,approval);
    let recovery=null;
    if(plan.state==='offline') {
      check(host,'无独立投递宿主');
      const {dir:store,b}=await sessions.binding(transport,pin);
      check(sha(JSON.stringify(b))===plan.identity,'投递前原会话绑定已变化');
      await host.preflight?.(b,transport.signal);
      check(Date.now()<plan.expires,'按需计划已过期');
      const dispatch=host.dispatch??sessionDispatch(host);
      recovery=await sessions.resume(transport,pin,b,{dir:store,expected:plan,
        onAccepted:receipt=>progress({state:'observing',receipt}),dispatch:async(e,stop)=>{
        check(Date.now()<plan.expires,'按需计划已过期');
        await progress({state:'sending',nonce:e.nonce,sessionHash:plan.sessionHash});
        return dispatch({...e,expires:Math.min(e.expires,plan.expires)},stop);
      }});
      await progress({state:'ready',recovery});
    }
    const live=await prepare(dir,config,undefined,false,{key:plan.key,expires:plan.expires});
    const t=live.plan.targets[0],task=t.task;
    check(live.plan.targets.length===1 && t.node_id===pin && t.name===plan.name && t.cents===plan.cents &&
      sha(t.session)===(recovery?.launcherHash??plan.launcherHash) && live.plan.digest===plan.digest &&
      live.plan.root===plan.root && live.plan.bytes===plan.bytes && equal(live.plan.files,plan.files) &&
      task.title===plan.title && task.payload.command===plan.command && equal(task.payload.args,plan.args) &&
      task.pinned_node_id===pin && task.affinity==='pin_local_only' && task.max_retries===0 && !task.retry_on_disconnect &&
      task.requires_approval && task.timeout_secs===plan.timeoutSecs,'恢复后原机、估价或编译计划不匹配，未上传');
    const report=await build(dir,{...config,approval:live.approval,out,progress,retryReads:true});
    const one=report.tasks[0];
    check(report.ok && one.node_id===pin && one.exit_code===0,'编译或取件未确认，核对原任务 '+one.id);
    const again=await fetchResults([one.id],{out});
    const two=again.tasks[0];
    check(again.ok && again.folder!==report.folder && two.id===one.id && two.node_id===pin && two.name===one.name &&
      two.sha256===one.sha256 && two.bytes===one.bytes,'复取回执不一致');
    const match=async suffix=>{
      const [a,b]=await Promise.all([report,again].map(r=>readFile(join(r.folder,one.id+suffix))));
      check(a.equals(b),'复取文件不一致');return a;
    };
    const binary=await match('.bin'),logs=await match('.events.json'),events=JSON.parse(logs);
    const starts=events.filter(e=>e.stream==='system' && e.message.startsWith('Started on node '));
    check(sha(binary)===one.sha256 && events.length<64 && starts.length===1 && Number.isSafeInteger(starts[0].seq) &&
      starts[0].message===`Started on node '${pin}'`,'未确认原机唯一启动或产物摘要');
    const probe=plan.digest==='454a3f1d3f57e8b37ddc8cad1a5ab970efb5e2d660a1cc6013ec6847d96d1e66';
    if(probe) check(binary.length>=64 && binary.subarray(0,7).equals(Buffer.from('7f454c46020101','hex')) &&
      [2,3].includes(binary.readUInt16LE(16)) && binary.readUInt16LE(18)===62 && binary.includes('orch-cloud-probe:42'),
      '原机探针 ELF 或标记不匹配');
    return {...report,recovery,refetched:again.folder,eventsSha256:sha(logs),startedSeq:starts[0].seq,probe};
  }
  return {reviewDemand,buildDemand};
}
module.exports={planner,options};
