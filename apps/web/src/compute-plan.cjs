// Browser and Node clients use the same direct-node inventory. A directory entry
// or a provider authorization is not an executable host.
function computeCandidates({nodes,cloud=[],control=[]},{project,scope='all',pin='',values=[100,0,1,1],tags=[],
    budget,cheapest=false,duration=10,os},now=Date.now(),mode='online') {
  const [cpu,mem,disk,slots]=values;
  if(!project || (os!=null && !['windows','linux','macos'].includes(os)) || !['all','cloud','local'].includes(scope) || values.length!==4 || cpu>100 || disk<1 || slots<1 ||
      !values.every(v=>Number.isSafeInteger(v)&&v>=0&&v<=4294967295) || !Number.isSafeInteger(duration) || duration<1 ||
      (budget!=null && (!Number.isSafeInteger(budget) || budget<0)) || tags.length>32 ||
      tags.some(t=>typeof t!=='string'||!t||t.length>128||t.startsWith('orch:capacity:'))) throw Error('计算需求无效');
  const candidates=[];
  for(const n of nodes) {
    const m=n.metrics,id=n.node_id;
    if(!id || (os && os!==n.os) || (pin && pin!==id) || !n.workspaces?.some(w=>w.project_id===project) ||
       tags.some(tag=>!n.tags?.some(t=>t.toLowerCase()===tag.toLowerCase()))) continue;
    const remote=id.startsWith('orch-cloud-'),unit=cloud.find(c=>c.node_id===id);
    if((scope==='cloud'&&!remote) || (scope==='local'&&remote)) continue;
    const ctl=control.find(c=>c.id===id),price=ctl?.cents??Infinity;
    if(ctl?.intent || ctl?.recovering || (budget!=null && price>budget) || (ctl?.minutes!=null && ctl.minutes<duration)) continue;
    const live=n.online && n.last_heartbeat_ms>0 && Math.abs(now-n.last_heartbeat_ms)<=90000;
    if(mode==='online' || mode==='wait') {
      const waiting=mode==='wait';
      if(remote && (ctl && ctl.mode!=='active' && ctl.mode!=null || !unit?.joined ||
          !(unit.status==='ready'||(waiting && unit.status==='busy')))) {
        if(!waiting || !pin || n.online || ctl?.mode!=='standby' || unit?.status!=='offline') continue;
      } else if(!live && !(waiting && pin && !remote && !n.online)) continue;
    } else if(!remote || n.online || ctl?.mode!==mode || (mode==='offline'&&!ctl.resumable) || unit?.status!=='offline') continue;
    if(!m || ![m.free_mem_mib,m.free_disk_gib,m.max_concurrency,m.active_tasks].every(v=>Number.isSafeInteger(v)&&v>=0) ||
       !Number.isFinite(m.cpu_usage_pct) || m.cpu_usage_pct<0 || m.max_concurrency<slots) continue;
    const free=m.max_concurrency-m.active_tasks;
    if(mode!=='wait' && (m.cpu_usage_pct>cpu || m.free_mem_mib<mem || m.free_disk_gib<disk || free<slots)) continue;
    const score=35*free/m.max_concurrency + .35*(100-m.cpu_usage_pct) +
      20*m.free_mem_mib/(8192+m.free_mem_mib) + 10*m.free_disk_gib/(32+m.free_disk_gib);
    candidates.push({n,score,price,session:ctl?.session,sync:ctl?.sync});
  }
  return candidates.sort((a,b)=>(cheapest && a.price-b.price) || b.score-a.score || a.n.node_id.localeCompare(b.n.node_id));
}

function planCompute(inventory,need,{title,command,args=[]},now=Date.now()) {
  const match=computeCandidates(inventory,need,now)[0] || (need.wait && computeCandidates(inventory,need,now,'wait')[0]);
  if(!match) throw Error('没有符合条件的已配对设备');
  if(typeof title!=='string' || !title.trim() || typeof command!=='string' || !command.trim() || command.includes('\0') ||
      !Array.isArray(args) || args.length>256 || args.some(a=>typeof a!=='string'||a.includes('\0'))) throw Error('计算命令或参数无效');
  return {title,project_id:need.project,timeout_secs:(need.duration??10)*60,affinity:'pin_local_only',pinned_node_id:match.n.node_id,
    requires_approval:true,max_retries:0,retry_on_disconnect:false,...(need.os?{required_os:need.os}:{}),
    required_tags:[...(need.tags||[]),'orch:capacity:'+(need.values||[100,0,1,1]).join(':')],
    payload:{kind:'build_test',command,args,env:{}}};
}

if(typeof module!=='undefined' && module.exports) module.exports={computeCandidates,planCompute};
