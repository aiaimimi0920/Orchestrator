'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {check,sha}=require('./io.cjs');

const limits={codex_cloud:30,antigravity_remote:60,muse_vm:15};
function provider(id) {
  const m=typeof id==='string' && /^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-([\w][\w.-]{0,79})$/.exec(id);
  return m && !(m[1]==='antigravity_remote' && m[2].toLowerCase()==='outside-of-project')?m[1]:null;
}
function requirePower(id,grant) {
  check(provider(id) && grant===id,'需要匹配的单设备授权：orch login <https://host> --lifecycle ID');
}
function phase(n,unit,r,now=Date.now()) {
  if(!n || !unit || !r) return 'unknown';
  if(r.recovering) return 'recovering';
  if(r.intent==='sleep') return 'draining';
  if(r.intent==='wake' || r.mode==='waking') return 'waking';
  if(['reauth','reclaimed'].includes(r.mode)) return r.mode;
  if(!Number.isSafeInteger(r.seen) || Math.abs(now-r.seen)>=45000 || r.mode==='offline')
    return n.online?'control_lost':'offline';
  if(r.mode==='standby' && n.online===false && unit.status==='offline' && !unit.joined) return 'standby';
  if(r.mode==='active' && n.online===true && unit.joined===true && ['ready','busy'].includes(unit.status) &&
      Number.isSafeInteger(n.last_heartbeat_ms) && Math.abs(now-n.last_heartbeat_ms)<=90000) return unit.status;
  return 'connecting';
}
function describe(n,unit,r,grant) {
  const state=phase(n,unit,r),id=unit.node_id;
  const next={offline:r?.resumable?'confirm_resume':'reconnect_original',reauth:'reauthorize',reclaimed:'recover',
    waking:'wait',draining:'wait',connecting:'wait',recovering:'wait',control_lost:'check_launcher',busy:'wait'};
  const scoped=grant===id && r?.sync===2 && n?.workspaces?.some(w=>w.project_id==='build') &&
    Array.isArray(n.tags) && !n.tags.some(t=>t.startsWith('loom-eval-v1:'));
  return {state,standbyLimitMinutes:limits[provider(id)],next:state==='standby'?
    (scoped && r.standbySession?'warm':'check_grant_or_launcher'):next[state]??null};
}

function snapshot(inv,id) {
  const one=(rows,key)=>{
    const hits=rows.filter(v=>v[key]===id);
    check(hits.length===1,'云设备记录缺失或不唯一');return hits[0];
  };
  const n=one(inv.nodes,'node_id'),unit=one(inv.cloud,'node_id'),r=one(inv.control,'id');
  check(r.sync===2 && n.workspaces?.some(w=>w.project_id==='build') && Array.isArray(n.tags) &&
    !n.tags.some(t=>t.startsWith('loom-eval-v1:')),'只允许托管云编译节点');
  const state=phase(n,unit,r),session=r.mode==='standby'?r.standbySession:r.session;
  return {state,session,r,n,unit};
}

// One intent per transition. A lost response is ambiguous; never replay.
function powerController({inventory,control,signal,lifecycle}) {
  return async function power(action,id,expected) {
    requirePower(id,lifecycle);
    check(action==='warm' || action==='sleep','只支持 warm / sleep');
    const warm=action==='warm',target=warm?'ready':'standby',from=warm?'standby':'ready';
    const before=snapshot(await inventory(),id),{session}=before;
    check(typeof session==='string' && /^[a-f0-9]{32}$/.test(session) && (!expected || expected.session===session ||
        (!warm && expected.sessionHash===sha(session))),
      `原启动器不可用或已更换（${before.state}），请核对原会话`);
    if(before.state===target) return {node_id:id,state:target,changed:false};
    check(before.state===from && !before.r.intent,`当前状态不允许 ${action}：${before.state}`);
    if(warm && expected) check((before.r.cents??null)===expected.cents && (before.r.minutes==null || before.r.minutes>=10),
      '估价或可用时长已变化，未唤醒');
    if(!warm) check(before.n.metrics?.active_tasks===0 && !before.r.outputs?.some(o=>o.state==='pending'),
      '设备仍有任务或待回传产物，未休眠');
    signal?.throwIfAborted();
    if(!warm && expected?.beforeSleep) {
      await expected.beforeSleep();
      signal?.throwIfAborted();
    }
    const deadline=Date.now()+45000;
    let receipt;
    try {receipt=await control({action,node_id:id,session});}
    catch(e) {
      signal?.throwIfAborted();
      throw Error(`${action} 未确认（${e.message}），请核对原节点，勿重放`,{cause:e});
    }
    check(receipt?.accepted===true,'控制请求未确认，请核对原节点，勿重复操作');
    while(Date.now()<deadline) {
      signal?.throwIfAborted();
      const cur=snapshot(await inventory(),id);
      check(cur.session===session && !cur.r.recovering && (!cur.r.intent || cur.r.intent===(warm?'wake':'sleep')),
        '设备会话或控制意图已变更，请核对原节点');
      const advanced=!warm || cur.n.last_heartbeat_ms>(before.n.last_heartbeat_ms??0);
      if(cur.state===target && advanced && Date.now()<deadline) return {node_id:id,state:target,changed:true};
      check(!['busy','offline','control_lost','reauth','reclaimed'].includes(cur.state),`设备状态已变更：${cur.state}`);
      await delay(Math.max(0,Math.min(1500,deadline-Date.now())),null,{signal});
    }
    throw Error(`${action} 已受理但状态未确认，请检查原启动器和外联审批，勿重放`);
  };
}
module.exports={provider,requirePower,describe,snapshot,powerController};
