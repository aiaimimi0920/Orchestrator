// Web-standard client for a trusted backend/Worker. Configuration and approval
// come from the business service, never from a public webhook request body.
const hex=(s,n)=>typeof s==='string' && s.length===n && /^[a-f0-9]+$/.test(s);
function requireValue(ok,reason) {if(!ok) throw Error(reason);}
async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}

const access=t=>typeof t==='string' && /^orch_compute_\d{13}\.[\w-]{43}\.[\w-]{43}$/.test(t);
export function cloudBusiness({origin,workspace,token,refreshToken},send=fetch) {
  requireValue(typeof origin==='string' && /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin) &&
    new URL(origin).origin===origin && hex(workspace,64) && (refreshToken===undefined ? access(token) :
    token===undefined && typeof refreshToken==='string' && /^orch_refresh_\d{13}\.[\w-]{43}\.[\w-]{43}$/.test(refreshToken)),
    'invalid cloud compute configuration');
  let expires=0,rotating;
  async function rpc(path,body,credential=token) {
    const r=await send(origin+'/auth/compute'+path,{
      method:body?'POST':'GET',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+credential,...(body?{'Content-Type':'application/json'}:{})},
      body:body?JSON.stringify(body):undefined,
    });
    if(!r.ok) throw Error('Hub HTTP '+r.status);
    return r.json();
  }
  async function rotate() {
    const r=await rpc('/refresh',{},refreshToken);
    requireValue(r.workspace===workspace && r.scope==='compute' && r.refresh_token===refreshToken && access(r.token) &&
      Number.isSafeInteger(r.refresh_expires) && Number.isSafeInteger(r.expires) && r.expires<=r.refresh_expires &&
      r.expires>Date.now(),'unexpected renewal receipt');
    token=r.token;expires=r.expires;
  }
  async function session(deadline=0) {
    // Refresh only before a read/submit, never retry a write on an ambiguous error.
    if(refreshToken && expires<Math.max(deadline,Date.now()+30000))
      await (rotating??=rotate().finally(()=>{rotating=undefined;}));
    const s=await rpc('/session');
    requireValue(s.workspace===workspace && s.scope==='compute' && s.direct===false && !s.lifecycle &&
      Number.isSafeInteger(s.expires) && s.expires>Date.now(),'wrong workspace, scope or expired grant');
    return s;
  }
  async function inspect(node_id,identity,deadline=0) {
    requireValue(typeof node_id==='string' && hex(identity,64) && Number.isSafeInteger(deadline),'invalid device');
    const s=await session(deadline);
    requireValue(deadline<=s.expires,'deadline outside grant');
    const [nodes,rows]=await Promise.all([rpc('/v1/nodes'),rpc('/v1/cloud-control',{action:'status'})]);
    const n=nodes.find(x=>x.node_id===node_id),r=rows.find(x=>x.id===node_id);
    requireValue(n && r,'unknown original device');
    const offline=n.online===false && r.mode==='offline' && !r.intent && !r.recovering;
    return {node_id,baseline:n.last_heartbeat_ms,cents:r.cents,offline,
      route:offline && r.resident===identity?'resident':offline && r.scheduled===identity?'scheduled':null};
  }
  async function submit({key,node_id,identity,cents,files,approved,deadline,route}) {
    requireValue(approved===true && hex(key,32) && hex(identity,64) && typeof node_id==='string' &&
      (cents===null || (Number.isSafeInteger(cents) && cents>=0)) && Array.isArray(files) &&
      ['resident','scheduled'].includes(route) && Number.isSafeInteger(deadline),'invalid approval');
    // Capture the approved bytes before yielding to a fetch or digest.
    const bytes=JSON.stringify(files);
    requireValue(bytes.length<=380*1024,'source too large');
    const digest=await sha256(new TextEncoder().encode(bytes));
    requireValue(deadline>Date.now()+(route==='scheduled'?240000:0) && deadline<=Date.now()+(route==='scheduled'?1140000:240000),
      'deadline outside grant');
    const device=await inspect(node_id,identity,deadline),baseline=device.baseline;
    requireValue(device.route===route && device.cents===cents && Number.isSafeInteger(baseline),'original device unavailable or changed');
    const j=await rpc('/v1/cloud-builds',{key,node_id,identity,cents,files:JSON.parse(bytes),digest,approved,deadline,route,baseline});
    requireValue(j.node_id===node_id && j.digest===digest && j.baseline===baseline && j.deadline===deadline &&
      /^task_s[a-f0-9]{32}$/.test(j.task) && j.state===(route==='scheduled'?'rendezvous':'waiting'),'unconfirmed handoff');
    return j;
  }
  // Read only: a timeout never causes another submission or a second approval.
  async function lookup(key,node_id) {
    requireValue(hex(key,32) && typeof node_id==='string','invalid task reference');
    await session();
    const {task}=await rpc('/v1/task-submissions',{action:'lookup',key});
    requireValue(task?.req?.pinned_node_id===node_id && task.req.payload?.args?.[4]==='build-'+key &&
      /^task_s[a-f0-9]{32}$/.test(task.task_id),'unconfirmed task');
    const j=await rpc('/v1/cloud-control',{action:'demand_status',node_id,task:task.task_id});
    requireValue(j.task===task.task_id && j.node_id===node_id && task.req.payload.args[0]===`orch-src-${j.digest}/main.rs`,'unconfirmed demand');
    return j;
  }
  async function collect(key,node_id) {
    const j=await lookup(key,node_id);
    requireValue(j.state==='succeeded' && j.second_ms>j.first_ms && j.first_ms>j.baseline && j.finished<=j.deadline,
      'incomplete recovery or missing exit receipt');
    const task=await rpc('/v1/tasks/'+j.task);
    requireValue(task.task_id===j.task && task.state==='succeeded' && task.assigned_node_id===node_id &&
      task.exit_code===0 && task.retry_count===0,'unexpected task result');
    const read=idx=>rpc('/v1/cloud-control',{action:'read',node_id,task:j.task,idx});
    const meta=await read(),chunk=384*1024;
    requireValue(meta.name==='build-'+key && hex(meta.hash,64) && Number.isSafeInteger(meta.size) &&
      meta.size>0 && meta.size<=16*1024*1024 && meta.parts===Math.ceil(meta.size/chunk),'invalid output receipt');
    const bytes=new Uint8Array(meta.size);
    for(let i=0;i<meta.parts;i++) {
      const {data}=await read(i);
      requireValue(typeof data==='string' && data.length<=524288,'invalid output part');
      const raw=atob(data),offset=i*chunk;
      requireValue(btoa(raw)===data && raw.length===Math.min(chunk,meta.size-offset),'invalid output length');
      for(let k=0;k<raw.length;k++) bytes[offset+k]=raw.charCodeAt(k);
    }
    requireValue(await sha256(bytes)===meta.hash,'output checksum mismatch');
    return {receipt:j,sha256:meta.hash,bytes};
  }
  return {inspect,submit,lookup,collect};
}
