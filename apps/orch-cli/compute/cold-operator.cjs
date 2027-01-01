'use strict';
// An operator supplies one atomic binding, never a URL from a project or Hub row.
const {check,sha}=require('./io.cjs');
const {provider}=require('./lifecycle.cjs');
const {opaque}=require('./cold-wake.cjs');
const {createClient}=require('./sdk.cjs');

const cents=n=>Number.isSafeInteger(n) && n>=0;
function binding(input) {
  const {origin,workspace,node_id,provider:name,instance}=input;
  check(typeof workspace==='string' && /^[a-f0-9]{64}$/.test(workspace) && name && provider(node_id)===name && opaque(instance),
    '冷启动目标无效');
  check(validOrigin(origin,true),'Hub 源无效');
  return Object.freeze({origin,workspace,node_id,provider:name,instance});
}
function validOrigin(value,local) {
  try {
    const u=new URL(value);
    return u.origin===value && (u.protocol==='https:' || (local && u.protocol==='http:' && u.hostname==='127.0.0.1'));
  } catch {return false;}
}
async function readJson(message) {
  check(/^application\/json(?:;|$)/i.test(message.headers.get('content-type')||''),'冷启动响应格式错误');
  let size=0;const bytes=[];
  for await(const b of message.body) {
    size+=b.length;check(size<=8192,'冷启动消息过大');bytes.push(b);
  }
  const obj=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(bytes)));
  check(obj && typeof obj==='object' && !Array.isArray(obj),'冷启动消息无效');
  return obj;
}
function readGrant(raw) {
  let grant;
  try {if(typeof raw==='string' && raw.length<=8192) grant=JSON.parse(raw);} catch {}
  check(grant?.version===1 && typeof grant.token==='string' && /^orch_cold_[a-zA-Z0-9_-]{43}$/.test(grant.token) &&
    cents(grant.maxStartCents) && Number.isSafeInteger(grant.expires) && grant.expires>Date.now(),
    '需要独立有效的运维预授权 ORCH_COLD_GRANT');
  const target=binding(grant);
  check(validOrigin(grant.endpoint,target.origin.startsWith('http:')) && grant.endpoint!==target.origin,'冷启动服务源无效');
  return {target,endpoint:grant.endpoint,token:grant.token,expires:grant.expires,maxStartCents:grant.maxStartCents};
}

async function runCold(transport,pin,raw,{auto=false,status=false}={}) {
  const {target,endpoint,token,expires,maxStartCents}=readGrant(raw);
  check(target.node_id===pin && transport.origin===target.origin && transport.workspace===target.workspace &&
    (transport.lifecycle===undefined || transport.lifecycle===pin) &&
    typeof auto==='boolean' && typeof status==='boolean' && !(status && auto),'冷启动授权与当前目标不匹配');
  async function call(action,signal,fields={}) {
    const left=expires-Date.now();
    check(left>0,'冷启动授权已过期');
    const deadline=AbortSignal.timeout(Math.min(left,30000));
    const res=await fetch(endpoint+'/v1/cold/'+action,{method:'POST',redirect:'error',
      signal:signal?AbortSignal.any([deadline,signal]):deadline,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,
        ...(fields.key?{'Idempotency-Key':fields.key}:{})},body:JSON.stringify({target,...fields})});
    if(res.status!==200) {await res.body?.cancel();throw Error('冷启动服务未确认');}
    return readJson(res);
  }
  if(status) {
    // No start or approval, even if the previous response was lost. Not a WS proof.
    try {
      const live=await call('inspect',transport.signal);
      check(live.instance===target.instance && opaque(live.revision) &&
        ['stopped','paused','starting','running'].includes(live.state) && (live.operation==null || opaque(live.operation)), '状态无效');
      return {node_id:pin,instanceHash:sha(target.instance),state:live.state,revisionHash:sha(live.revision),
        operationHash:live.operation?sha(live.operation):null,observedOnly:true};
    } catch {transport.signal?.throwIfAborted();throw Error('无法确认厂商状态，勿重放');}
  }
  const coldAdapter={...target,async inspect(_,signal) {
    const live=await call('inspect',signal);
    if(['paused','stopped'].includes(live.state)) check(cents(live.startCents) && live.startCents<=maxStartCents,'超出启动预算');
    return live;
  },async start(_,{revision,state,startCents,idempotencyKey:key,signal}) {
    check(cents(startCents) && startCents<=maxStartCents && expires-Date.now()>120000,'启动预算或授权时长不足');
    return call('start',signal,{revision,state,startCents,key});
  }};
  const client=createClient(transport,{coldAdapter});
  const {approval,...plan}=await client.coldStart(pin);
  if(!auto) return {...plan,maxStartCents,expires};
  check(expires-Date.now()>120000,'预授权时长不足，请保留至少两分钟');
  return client.coldStart(pin,{approval});
}
module.exports={runCold,binding,cents,readJson};
