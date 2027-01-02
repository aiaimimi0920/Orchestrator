import {configuration,decodeBase64,sha256Hex,validHandle} from './identity.mjs';
import {cloudIdentity} from './cloud-providers.mjs';
import {cloudBuild} from './compute-access.mjs';
import {realm} from './session.mjs';

const day=86400000, windowMs=1140000;
const files=[['main.rs',btoa('fn main() {\n    println!("orch-cloud-probe:42");\n}\n')]];
const digest='280252e46f945b270f3f9339071f5f60c1cac6d956062002538253f14e783c33';
const hash=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const key=()=>crypto.randomUUID().replaceAll('-','');

// Times are the UTC milliseconds of the business events, not vendor wakeups.
export function trialOffer(v) {
  const now=Date.now();
  return v && Object.keys(v).every(k=>['proof','until','workspace','node_id','identity','baseline','cents','times','approved'].includes(k)) &&
    validHandle(v.proof) && Number.isSafeInteger(v.until) && v.until>now && v.until<=now+330000 &&
    v.approved===true && hash(v.workspace) && typeof v.node_id==='string' && !!cloudIdentity(v.node_id) && hash(v.identity) &&
    (v.cents===null || v.cents===0) && Number.isSafeInteger(v.baseline) && v.baseline>0 && v.baseline<=now &&
    Array.isArray(v.times) && v.times.length>0 && v.times.length<=5 && v.times.every((t,i)=>Number.isSafeInteger(t) &&
      t>now && t+windowMs<now+day && (!i || t-v.times[i-1]>=1800000));
}

export async function trialCommand(storage,path,input) {
  return storage.transaction(async tx=>{
    const now=Date.now(),row=await tx.get('grant');
    if(!row || row.expires<=now) return null;
    if(path==='/trial/open') {
      const {plan}=input,s=row.data;
      if(row.trial || s.used || s.direct || s.lifecycle || s.targets || s.rememberSecs!==86400 ||
        s.realm!==input.realm || s.workspace!==plan.workspace || plan.times[0]<=now ||
        plan.times.at(-1)+windowMs>=s.expires) return null;
      row.trial={...plan,opened:now,until:s.expires,state:'armed',due:plan.times[0],events:[],revision:0};
      // Seven days of evidence, never seven extra days of authority.
      row.expires=s.expires+7*day;
      row.data={realm:s.realm,parent:s.parent,workspace:s.workspace};
    } else {
      if(!row.trial || row.data.realm!==input.realm || row.data.workspace!==input.workspace) return null;
      if(path==='/trial/status') return row.trial;
      if(path!=='/trial/stop') return null;
      if(['blocked','stopped','complete'].includes(row.trial.state)) return row.trial;
      Object.assign(row.trial,{state:'stopped',due:row.expires,revision:row.trial.revision+1});
    }
    await tx.put('grant',row);await tx.setAlarm(row.trial.due);
    return row.trial;
  });
}

// Only these internal calls can originate here. Neither public requests nor
// persisted inputs select a URL, owner header, executable or arbitrary source.
function transport(env,workspace) {
  const ns=env.ACCOUNT_HUB,hub=ns.get(ns.idFromString(workspace));
  return (path,body)=>hub.fetch('https://hub.internal'+path,{
    method:body?'POST':'GET',headers:{'X-Orch-Owner':'verified','Content-Type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{})});
}
async function read(r) {
  const response=await r;
  if(!response.ok) throw Error('trial read failed');
  return response.json();
}
async function collect(send,p,e,j) {
  const task=await read(send('/v1/tasks/'+e.task));
  if(task.task_id!==e.task || task.state!=='succeeded' || task.exit_code!==0 || task.retry_count!==0 ||
      task.assigned_node_id!==p.node_id || !(j.second_ms>j.first_ms && j.first_ms>e.baseline && j.finished<=j.deadline)) return false;
  const part=idx=>read(send('/v1/cloud-control',{action:'read',node_id:p.node_id,task:e.task,idx}));
  const meta=await part(),chunk=393216;
  if(meta.name!=='build-'+e.key || !hash(meta.hash) || !Number.isSafeInteger(meta.size) || meta.size<64 ||
      meta.size>16*1024*1024 || meta.parts!==Math.ceil(meta.size/chunk)) return false;
  const bytes=new Uint8Array(meta.size);
  for(let i=0;i<meta.parts;i++) {
    const data=decodeBase64((await part(i)).data,Math.min(chunk,meta.size-i*chunk));
    if(!data) return false;
    bytes.set(data,i*chunk);
  }
  if(![127,69,76,70,2,1,1].every((v,i)=>bytes[i]===v) || bytes[18]!==62 || bytes[19]!==0 ||
    await sha256Hex(bytes)!==meta.hash) return false;
  const nodes=await read(send('/v1/nodes')),n=nodes.find(x=>x.node_id===p.node_id);
  if(n?.online!==false || !(n.last_heartbeat_ms>=j.second_ms)) return false;
  Object.assign(e,{sha256:meta.hash,size:meta.size,exit:task.exit_code,retries:task.retry_count,
    first:j.first_ms,second:j.second_ms,finished:j.finished,offline:n.last_heartbeat_ms,collected:Date.now()});
  return true;
}

export async function trialAlarm(storage,env,row) {
  const p=row.trial,now=Date.now();
  // Cancellation and an older alarm must never overwrite each other.
  async function save(state,due,reason) {
    return storage.transaction(async tx=>{
      const current=await tx.get('grant');
      if(current?.trial?.revision!==p.revision) return false;
      const next={...p,state,due,revision:p.revision+1,...(reason?{reason}:{})};
      await tx.put('grant',{...row,trial:next});await tx.setAlarm(due);
      return next;
    });
  }
  const block=reason=>save('blocked',row.expires,reason);
  if(p.due>now) return save(p.state,p.due);
  if(p.state==='observing') return save('complete',row.expires);
  if(p.state==='issuing') return block('submission_unconfirmed');
  if(now>=p.until) return block('grant_expired');
  const cfg=configuration(env);
  if(!cfg || realm(cfg)!==row.data.realm) return block('realm_changed');
  const ns=env.BROWSER_GRANT,parent=ns.get(ns.idFromString(row.data.parent));
  if(await read(parent.fetch('https://grant.internal/compute-parent'))!==p.workspace) return block('parent_revoked');
  const send=transport(env,p.workspace),node_id=p.node_id;
  if(p.state==='armed') {
    if(Date.now()>p.due+120000) return block('missed_window');
    const deadline=p.due+windowMs,baseline=p.events.at(-1)?.offline??p.baseline;
    const e={key:key(),at:Date.now(),baseline,deadline};p.events.push(e);
    // Store the unique event BEFORE any submission. Even if the alarm worker
    // dies between native task creation and tracking, never replay the write.
    const issuing=await save('issuing',Date.now()+60000);
    if(!issuing) return;
    Object.assign(p,issuing);
    const result=await cloudBuild({node_id,baseline,deadline,files,digest,identity:p.identity,cents:p.cents,
      key:e.key,route:'scheduled',approved:true},{expires:p.until,tasks:[]},send,async ids=>{
        e.task=ids[0];
        const tracked=await save('issuing',p.due);
        if(tracked) Object.assign(p,tracked);
        return !!tracked;
      });
    if(!result.ok) return block('submission_http_'+result.status);
    const j=await result.json();
    if(j.task!==e.task || j.node_id!==node_id || j.state!=='rendezvous') return block('submission_unconfirmed');
    return save('waiting',Date.now()+30000);
  }
  if(p.state!=='waiting') return block('unknown_state');
  const e=p.events.at(-1);
  const j=await read(send('/v1/cloud-control',{action:'demand_status',node_id,task:e.task}));
  if(j.task!==e.task || j.node_id!==node_id || j.digest!==digest || j.baseline!==e.baseline) return block('receipt_changed');
  if(j.state==='blocked') return block(j.reason);
  if(j.state!=='succeeded') return now>e.deadline+30000?block('missing_receipt'):save('waiting',Date.now()+30000);
  if(!await collect(send,p,e,j)) return block('collection_failed');
  const next=p.times[p.events.length];
  return next?save('armed',next):save('observing',p.until);
}
