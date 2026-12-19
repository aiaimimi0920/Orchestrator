import {decodeBase64,digest,error,json,loomIdForKey,random,validBearer} from './identity.mjs';
import {confirmedJson,readBoundedJson} from './bounded-body.mjs';

export const ENROLLMENT_URL='https://loom-enrollment.internal/internal/loom/enroll';
export const ENROLLED_LOOMS_URL='https://loom-enrollment.internal/internal/loom/enrolled';
export const BINDING_TOMBSTONE_URL='https://loom-enrollment.internal/internal/loom/tombstone';
export const BINDING_SUSPEND_URL='https://loom-enrollment.internal/internal/loom/suspend';
const LIMIT=4096;
const fields=['protocol','issuer','subject','audience','loomId','publicKey','bindingVersion',
  'enrollmentGeneration','label','verifiedAt','expiresAt'];
const exact=(value,keys)=>value!==null && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
export function validEnrollmentInput(value) {
  return exact(value,['ticket','signature']) && !!decodeBase64(value.ticket,32,true) && !!decodeBase64(value.signature,64);
}
export async function verifiedEnrollment(value,cfg,now=Date.now()) {
  if(!exact(value,fields) || value.protocol!=='loom.enrollment.v1' || value.issuer!==cfg.issuer ||
      value.audience!==cfg.origin || typeof value.subject!=='string' || !value.subject.trim() ||
      value.subject.length>255 || typeof value.loomId!=='string' || !/^loom-[a-f0-9]{64}$/.test(value.loomId) ||
      typeof value.label!=='string' || !value.label.trim() || value.label.length>100 ||
      /[\u0000-\u001f\u007f]/.test(value.label) ||
      ![value.bindingVersion,value.enrollmentGeneration].every(v=>Number.isSafeInteger(v) && v>0) ||
      ![value.verifiedAt,value.expiresAt].every(v=>Number.isSafeInteger(v) && v>0 && v<=8640000000000000) ||
      value.verifiedAt>now || value.expiresAt<=now || value.verifiedAt>=value.expiresAt) return false;
  const key=decodeBase64(value.publicKey,32);
  if(!key || key.every((b,i)=>i===0?b<=1:b===0)) return false;
  return value.loomId===await loomIdForKey(key);
}
function serviceCredentials(env) {
  const id=env.NACCOUNT_ORCH_CLIENT_ID, secret=env.NACCOUNT_ORCH_CLIENT_SECRET;
  if(typeof id!=='string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id) ||
      typeof secret!=='string' || !secret.trim() || secret.length>4096 || /[^\x21-\x7e]/.test(secret)) return null;
  return {id,authorization:'Basic '+btoa(id+':'+secret)};
}
export async function enroll(req,env,cfg) {
  const credentials=serviceCredentials(env);
  if(!credentials || !env.ACCOUNT_HUB) return error('Loom 登记服务尚未配置。',503);
  const signal=AbortSignal.timeout(10000);
  try {
    const parsed=await readBoundedJson(req,signal,LIMIT);
    if(parsed.status || !validEnrollmentInput(parsed.value)) return error('登记请求无效；仅接受 ticket 和 signature。',parsed.status||400);
    // One shared deadline, no retry, no redirect, and no persistent S2S tokens.
    const tokenResponse=await fetch(`${cfg.issuer}/oauth2/v1/token`,{method:'POST',redirect:'manual',signal,
      headers:{Authorization:credentials.authorization,'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'client_credentials',client_id:credentials.id,scope:'loom.enroll.consume'})});
    const token=await confirmedJson(tokenResponse,signal,32*1024);
    if(!tokenResponse.ok) return error('Loom 登记身份服务暂不可用。',503);
    if(!validBearer(token) || token.scope!=='loom.enroll.consume')
      return error('Loom 登记身份响应无效。',502);
    const consume=await fetch(`${cfg.issuer}/api/loom/v1/enrollment/consume`,{method:'POST',redirect:'manual',signal,
      headers:{Authorization:`Bearer ${token.access_token}`,'Content-Type':'application/json'},
      body:JSON.stringify({...parsed.value,audience:cfg.origin})});
    const record=await confirmedJson(consume,signal,16*1024);
    if(!consume.ok) return error('登记票据未获确认，请在 Loom 申请新票据。',[403,409].includes(consume.status)?consume.status:503);
    if(!await verifiedEnrollment(record,cfg)) return error('Loom 登记结果校验失败，请申请新票据。',502);
    signal.throwIfAborted();
    const ns=env.ACCOUNT_HUB, id=ns.idFromName(await digest(JSON.stringify([cfg.issuer,record.subject])));
    // Only the server constructs this internal request. No caller headers,
    // owner selector, browser cookie, S2S token, ticket or signature cross it.
    const stored=await ns.get(id).fetch(new Request(ENROLLMENT_URL,{method:'POST',signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({loomId:record.loomId,label:record.label,
        bindingVersion:record.bindingVersion,enrollmentGeneration:record.enrollmentGeneration,lastEnrolledAt:record.verifiedAt})}));
    const ack=await confirmedJson(stored,signal,256);
    signal.throwIfAborted();
    if(!exact(ack,['registered']) || ack.registered!==true)
      return error('登记未完成，请在 Loom 申请新票据。',stored.status===409?409:503);
    return json({loomId:record.loomId,workspace:id.toString(),state:'registered',online:null,canExecute:false});
  } catch {
    return error('未确认 Loom 登记结果，请在 Loom 申请新票据后重试。',503);
  }
}

const s2sFields=['protocol','issuer','audience','nonce','subject','loomId','publicKey',
  'bindingVersion','enrollmentGeneration','status','revokedAt','checkedAtMs','validUntilMs'];
const positive=n=>Number.isSafeInteger(n) && n>0;
const unknown=reason=>({observation:'unconfirmed',reason});

async function mintStatusToken(cfg,credentials,signal) {
  const res=await fetch(`${cfg.issuer}/oauth2/v1/token`,{method:'POST',redirect:'manual',signal,
    headers:{Authorization:credentials.authorization,'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'client_credentials',client_id:credentials.id,scope:'loom.binding.status'})});
  const token=await confirmedJson(res,signal,32*1024);
  if(!res.ok || !validBearer(token) || typeof token.scope!=='string' ||
      !token.scope.split(' ').includes('loom.binding.status')) return null;
  return token.access_token;
}
async function checkOneWithToken(accessToken,env,cfg,stub,workspaceId,loomId,signal) {
  const nonce=random();
  const res=await fetch(`${cfg.issuer}/api/loom/v1/bindings/status`,{method:'POST',redirect:'manual',signal,
    headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},
    body:JSON.stringify({loomId,audience:cfg.origin,nonce})});
  if(res.status===404) return {observation:'not_found'};
  const r=await confirmedJson(res,signal,16*1024);
  const now=Date.now();
  if(!res.ok || !exact(r,s2sFields) || r.protocol!=='loom.binding.status.v1' ||
      r.issuer!==cfg.issuer || r.audience!==cfg.origin || r.nonce!==nonce || r.loomId!==loomId ||
      typeof r.subject!=='string' || !r.subject.trim() || r.subject.length>255 ||
      ![r.bindingVersion,r.enrollmentGeneration,r.checkedAtMs,r.validUntilMs].every(positive) ||
      !['active','denied','revoked'].includes(r.status) ||
      (r.status==='revoked'?!positive(r.revokedAt):(r.revokedAt!==null && !positive(r.revokedAt))) ||
      r.checkedAtMs>now+2000 || now>=r.validUntilMs || r.validUntilMs<=r.checkedAtMs ||
      r.validUntilMs-r.checkedAtMs>30000) return unknown('invalid_receipt');
  const keyBytes=decodeBase64(r.publicKey,32);
  if(!keyBytes || keyBytes.every((b,i)=>i===0?b<=1:b===0) || await loomIdForKey(keyBytes)!==loomId)
    return unknown('invalid_key');
  const expectedWorkspace=String(env.ACCOUNT_HUB.idFromName(await digest(JSON.stringify([cfg.issuer,r.subject]))));
  if(expectedWorkspace!==String(workspaceId)) return {observation:'not_found'};
  if(r.status==='revoked') {
    const tomb=await stub.fetch(new Request(BINDING_TOMBSTONE_URL,{method:'POST',signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({loomId,bindingVersion:r.bindingVersion,
        enrollmentGeneration:r.enrollmentGeneration,revokedAtMs:r.revokedAt,checkedAtMs:r.checkedAtMs})}));
    const ack=await confirmedJson(tomb,signal,256);
    if(!tomb.ok || ack?.revoked!==true) return unknown(tomb.status===409?'stale_binding':'storage_unavailable');
    return {observation:'revoked',bindingVersion:r.bindingVersion,enrollmentGeneration:r.enrollmentGeneration};
  }
  if(r.status==='denied') {
    const susp=await stub.fetch(new Request(BINDING_SUSPEND_URL,{method:'POST',signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({loomId})}));
    const ack=await confirmedJson(susp,signal,256);
    if(!susp.ok || ack?.suspended!==true) return unknown('storage_unavailable');
    return {observation:'denied',bindingVersion:r.bindingVersion,enrollmentGeneration:r.enrollmentGeneration};
  }
  return {observation:'active',bindingVersion:r.bindingVersion,enrollmentGeneration:r.enrollmentGeneration};
}
export async function queryBindingStatus(env,cfg,workspaceId,loomId,timeoutMs=8000) {
  if(typeof loomId!=='string' || !/^loom-[0-9a-f]{64}$/.test(loomId)) return unknown('invalid_instance');
  const credentials=serviceCredentials(env);
  if(!credentials || !cfg || !env?.ACCOUNT_HUB) return unknown('not_configured');
  const signal=AbortSignal.timeout(timeoutMs);
  try {
    const stub=env.ACCOUNT_HUB.get(env.ACCOUNT_HUB.idFromString(String(workspaceId)));
    const accessToken=await mintStatusToken(cfg,credentials,signal);
    if(!accessToken) return unknown('token_unavailable');
    return await checkOneWithToken(accessToken,env,cfg,stub,workspaceId,loomId,signal);
  } catch {
    return unknown(signal.aborted?'timeout':'unavailable');
  }
}
export async function reconcileWorkspaceBindings(env,cfg,workspaceId,timeoutMs=8000) {
  const credentials=serviceCredentials(env);
  if(!credentials || !cfg || !env?.ACCOUNT_HUB) return {ok:false,reason:'not_configured'};
  const signal=AbortSignal.timeout(timeoutMs);
  try {
    const stub=env.ACCOUNT_HUB.get(env.ACCOUNT_HUB.idFromString(String(workspaceId)));
    const listRes=await stub.fetch(new Request(ENROLLED_LOOMS_URL,{method:'GET',signal}));
    const listJson=await confirmedJson(listRes,signal,16*1024);
    if(!listRes.ok || !Array.isArray(listJson?.loomIds)) return {ok:false,reason:'storage_unavailable'};
    if(listJson.loomIds.length===0) return {ok:true,checked:0};
    const accessToken=await mintStatusToken(cfg,credentials,signal);
    if(!accessToken) return {ok:false,reason:'token_unavailable'};
    for(const loomId of listJson.loomIds) {
      const obs=await checkOneWithToken(accessToken,env,cfg,stub,workspaceId,loomId,signal);
      if(obs.observation==='unconfirmed') return {ok:false,reason:obs.reason};
    }
    return {ok:true,checked:listJson.loomIds.length};
  } catch {
    return {ok:false,reason:signal.aborted?'timeout':'unavailable'};
  }
}
