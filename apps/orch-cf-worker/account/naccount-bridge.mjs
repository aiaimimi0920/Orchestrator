import {decodeBase64,digest,error,json,loomIdForKey,validBearer} from './identity.mjs';
import {confirmedJson,readBoundedJson} from './bounded-body.mjs';

export const NACCOUNT_STORE_TOKENS_URL='https://naccount-vault.internal/internal/naccount/store-tokens';
export const LOOM_CONNECT_INTERNAL_URL='https://loom-connect.internal/internal/loom/connect';

const enc=new TextEncoder();
const dec=new TextDecoder('utf-8',{fatal:true});
const jwksCache=new Map();

function decodeB64UrlBytes(part,maxBytes=2048) {
  if(typeof part!=='string' || !part || part.length>maxBytes*2 || !/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try {
    const padded=part.replaceAll('-','+').replaceAll('_','/')+'='.repeat((4-(part.length%4))%4);
    const bin=atob(padded);
    if(bin.length>maxBytes) return null;
    return Uint8Array.from(bin,c=>c.charCodeAt(0));
  } catch { return null; }
}

function decodeJwtJson(part,maxBytes=4096) {
  const bytes=decodeB64UrlBytes(part,maxBytes);
  if(!bytes) return null;
  try { return JSON.parse(dec.decode(bytes)); } catch { return null; }
}

async function deriveVaultKey(masterSecret,workspace) {
  const hmacKey=await crypto.subtle.importKey('raw',enc.encode(masterSecret),
    {name:'HMAC',hash:'SHA-256'},false,['sign']);
  const raw=await crypto.subtle.sign('HMAC',hmacKey,enc.encode(`orch.naccount.vault.v1:${workspace}`));
  return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
}

export async function storeNaccountTokens(storage,masterSecret,workspace,body) {
  if(!body || typeof body!=='object' || typeof body.sub!=='string' || !body.sub.trim() ||
      typeof body.accessToken!=='string' || !body.accessToken || !Number.isSafeInteger(body.expiresAt))
    return error('委托凭据参数无效。',400);
  const key=await deriveVaultKey(masterSecret,workspace);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const plain=enc.encode(JSON.stringify({
    accessToken:body.accessToken,
    refreshToken:typeof body.refreshToken==='string' && body.refreshToken ? body.refreshToken : null,
  }));
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,plain));
  const now=Date.now();
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_naccount_credentials (
    id INTEGER PRIMARY KEY CHECK(id=1),
    sub TEXT NOT NULL,
    cipher BLOB NOT NULL,
    iv BLOB NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`);
  storage.sql.exec(`INSERT INTO orch_naccount_credentials (id,sub,cipher,iv,expires_at_ms,updated_at_ms)
    VALUES (1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      sub=excluded.sub,cipher=excluded.cipher,iv=excluded.iv,
      expires_at_ms=excluded.expires_at_ms,updated_at_ms=excluded.updated_at_ms`,
    body.sub,cipher,iv,body.expiresAt,now);
  return json({stored:true});
}

export async function encryptSessionToken(masterSecret,workspace,sub,accessToken,expiresAt) {
  if(typeof masterSecret!=='string' || !sub || !accessToken) return null;
  const key=await deriveVaultKey(masterSecret,workspace);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const plain=enc.encode(JSON.stringify({sub,accessToken,expiresAt}));
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,plain));
  const combined=new Uint8Array(12+cipher.length);
  combined.set(iv,0); combined.set(cipher,12);
  let bin='';
  for(let i=0;i<combined.length;i++) bin+=String.fromCharCode(combined[i]);
  return btoa(bin).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}

async function decryptSessionHeader(masterSecret,workspace,headerVal) {
  if(typeof masterSecret!=='string' || typeof headerVal!=='string' || !headerVal) return null;
  const combined=decodeB64UrlBytes(headerVal,8192);
  if(!combined || combined.length<=12) return null;
  try {
    const key=await deriveVaultKey(masterSecret,workspace);
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:combined.subarray(0,12)},key,combined.subarray(12));
    const parsed=JSON.parse(dec.decode(new Uint8Array(plain)));
    if(parsed?.expiresAt>Date.now()+5000 && typeof parsed.accessToken==='string' && typeof parsed.sub==='string')
      return {sub:parsed.sub,accessToken:parsed.accessToken};
  } catch { /* ignore */ }
  return null;
}

async function getValidNaccountToken(storage,masterSecret,cfg,workspace,signal,sessionHeader=null) {
  if(!cfg || typeof masterSecret!=='string') return null;
  const hasTable=storage.sql.exec(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_naccount_credentials'").toArray().length>0;
  if(!hasTable) return decryptSessionHeader(masterSecret,workspace,sessionHeader);
  const row=storage.sql.exec(
    'SELECT sub,cipher,iv,expires_at_ms FROM orch_naccount_credentials WHERE id=1').toArray()[0];
  if(!row) return decryptSessionHeader(masterSecret,workspace,sessionHeader);
  let secret;
  try {
    const key=await deriveVaultKey(masterSecret,workspace);
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(row.iv)},key,new Uint8Array(row.cipher));
    secret=JSON.parse(dec.decode(new Uint8Array(plain)));
  } catch { return null; }
  if(row.expires_at_ms>Date.now()+30000 && typeof secret?.accessToken==='string')
    return {sub:row.sub,accessToken:secret.accessToken};
  if(typeof secret?.refreshToken!=='string' || !secret.refreshToken)
    return decryptSessionHeader(masterSecret,workspace,sessionHeader);
  try {
    const started=Date.now();
    const res=await fetch(`${cfg.issuer}/oauth2/v1/token`,{
      method:'POST',redirect:'manual',signal,
      body:new URLSearchParams({grant_type:'refresh_token',client_id:cfg.client,refresh_token:secret.refreshToken}),
    });
    const refreshed=await confirmedJson(res,signal,32*1024);
    if(!res.ok || !validBearer(refreshed)) return null;
    const expiresAt=started+Math.min(3600,refreshed.expires_in)*1000;
    const nextRefresh=typeof refreshed.refresh_token==='string' && refreshed.refresh_token
      ? refreshed.refresh_token : secret.refreshToken;
    await storeNaccountTokens(storage,masterSecret,workspace,{
      sub:row.sub,accessToken:refreshed.access_token,refreshToken:nextRefresh,expiresAt,
    });
    return {sub:row.sub,accessToken:refreshed.access_token};
  } catch { return null; }
}

function resolveEasyEmailOverride(cfg,env,defaultUrl) {
  if(cfg?.local && typeof env?.ORCH_TEST_EASYEMAIL_API==='string' && env.ORCH_TEST_EASYEMAIL_API.startsWith('http://127.0.0.1:'))
    return env.ORCH_TEST_EASYEMAIL_API;
  return defaultUrl;
}

async function mintAppDelegation(cfg,env,accessToken,targetApp,scopes,signal) {
  const res=await fetch(`${cfg.issuer}/api/orch/v1/delegations/token`,{
    method:'POST',redirect:'manual',signal,
    headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},
    body:JSON.stringify({targetApp,...(scopes?{scopes}:{})}),
  });
  const body=await confirmedJson(res,signal,16*1024);
  if(!res.ok || body?.protocol!=='naccount.delegation.v1' || typeof body.accessToken!=='string' || typeof body.apiBaseUrl!=='string')
    throw Error(body?.message||body?.error||`delegation_${res.status}`);
  return {...body,apiBaseUrl:resolveEasyEmailOverride(cfg,env,body.apiBaseUrl)};
}

export async function handleConnectedApps(storage,env,cfg,workspace,sessionHeader=null) {
  const signal=AbortSignal.timeout(10000);
  const cred=await getValidNaccountToken(storage,env?.ORCH_MASTER_SECRET,cfg,workspace,signal,sessionHeader);
  if(!cred) return json({connected:false,apps:[],looms:[],easyemail:null});
  try {
    const dirRes=await fetch(`${cfg.issuer}/api/orch/v1/directory`,{
      method:'GET',redirect:'manual',signal,headers:{Authorization:`Bearer ${cred.accessToken}`},
    });
    const dir=await confirmedJson(dirRes,signal,64*1024);
    if(!dirRes.ok || dir?.protocol!=='naccount.directory.v1')
      return json({connected:false,apps:[],looms:[],easyemail:null});
    const apps=Array.isArray(dir.apps)?dir.apps:[];
    const looms=Array.isArray(dir.looms)?dir.looms:[];
    let easyemail=null;
    const mailApp=apps.find(a=>a?.appKey==='easyemail');
    if(mailApp) {
      try {
        const del=await mintAppDelegation(cfg,env,cred.accessToken,'easyemail',['mail:read'],signal);
        const stRes=await fetch(`${del.apiBaseUrl}/api/v1/orch/status`,{
          method:'GET',redirect:'manual',signal,headers:{Authorization:`Bearer ${del.accessToken}`},
        });
        const st=await confirmedJson(stRes,signal,64*1024);
        easyemail=stRes.ok && st ? {
          bound:true,appBaseUrl:mailApp.appBaseUrl,apiBaseUrl:del.apiBaseUrl,
          mailboxes:Array.isArray(st.mailboxes)?st.mailboxes:[],counts:st.counts||null,
        } : {bound:true,appBaseUrl:mailApp.appBaseUrl,error:`status_${stRes.status}`};
      } catch(e) {
        easyemail={bound:true,appBaseUrl:mailApp.appBaseUrl,error:e.message||'unavailable'};
      }
    }
    return json({connected:true,sub:dir.sub,apps,looms,easyemail});
  } catch {
    return json({connected:false,apps:[],looms:[],easyemail:null});
  }
}

function normalizeRecipients(v) {
  if(Array.isArray(v)) return v.map(s=>String(s).trim()).filter(Boolean);
  if(typeof v==='string') return v.split(',').map(s=>s.trim()).filter(Boolean);
  return [];
}

async function runEasyEmailAction(cfg,env,accessToken,taskId,action,rawParams,signal) {
  const act=String(action||'').trim().toLowerCase();
  const p=rawParams && typeof rawParams==='object' && !Array.isArray(rawParams) ? rawParams : {};
  const isSend=['send','send_email','reply','reply_email'].includes(act);
  const isSync=['sync','sync_mailboxes'].includes(act);
  const scopes=isSend?['mail:send','mail:read']:isSync?['mail:sync','mail:read']:['mail:read'];
  const del=await mintAppDelegation(cfg,env,accessToken,'easyemail',scopes,signal);
  const headers={Authorization:`Bearer ${del.accessToken}`};
  let url=`${del.apiBaseUrl}/api/v1/orch/mailboxes`, method='GET', body;
  if(act==='list_mailboxes' || act==='status') {
    url=`${del.apiBaseUrl}/api/v1/orch/mailboxes`;
  } else if(isSync) {
    method='POST'; url=`${del.apiBaseUrl}/api/v1/orch/sync`;
    headers['Content-Type']='application/json';
    body=JSON.stringify({...(p.sourceKind?{sourceKind:p.sourceKind}:{}),...(p.sourceId?{sourceId:p.sourceId}:{})});
  } else if(['list_messages','search_messages','inbox'].includes(act)) {
    const q=new URLSearchParams();
    for(const k of ['sources','folder','q','unreadOnly','limit','cursor'])
      if(p[k]!==undefined && p[k]!==null && String(p[k])!=='') q.set(k,String(p[k]));
    url=`${del.apiBaseUrl}/api/v1/orch/messages${q.size?`?${q}`:''}`;
  } else if(['read_message','get_message'].includes(act)) {
    if(!p.sourceKind || !p.sourceId || !p.messageId)
      return {succeeded:false,summary:'read_message 需要 sourceKind、sourceId 与 messageId。'};
    url=`${del.apiBaseUrl}/api/v1/orch/messages/${encodeURIComponent(p.sourceKind)}/${encodeURIComponent(p.sourceId)}/${encodeURIComponent(p.messageId)}`;
  } else if(isSend) {
    const to=normalizeRecipients(p.to);
    if(!p.sourceKind || !p.sourceId || !to.length)
      return {succeeded:false,summary:`${act} 需要 sourceKind、sourceId 与收件人 to。`};
    method='POST'; url=`${del.apiBaseUrl}/api/v1/orch/send`;
    headers['Content-Type']='application/json';
    headers['Idempotency-Key']=`orch_${taskId}`;
    body=JSON.stringify({
      sourceKind:p.sourceKind,sourceId:p.sourceId,to,
      ...(p.cc?{cc:normalizeRecipients(p.cc)}:{}),...(p.bcc?{bcc:normalizeRecipients(p.bcc)}:{}),
      subject:String(p.subject ?? ''),
      ...(p.bodyText!==undefined || p.text!==undefined ? {bodyText:String(p.bodyText ?? p.text ?? '')} : {}),
      ...(p.bodyHtml!==undefined || p.html!==undefined ? {bodyHtml:String(p.bodyHtml ?? p.html ?? '')} : {}),
      ...(p.inReplyTo?{inReplyTo:String(p.inReplyTo)}:{}),
      ...(p.references?{references:normalizeRecipients(p.references)}:{}),
    });
  } else {
    return {succeeded:false,summary:`不支持的 EasyEmail 动作：${act}`};
  }
  const res=await fetch(url,{method,redirect:'manual',signal,headers,...(body?{body}:{})});
  const payload=await confirmedJson(res,signal,256*1024);
  const output=payload?JSON.stringify(payload,null,2):null;
  if(!res.ok) return {succeeded:false,summary:`EasyEmail 返回 HTTP ${res.status}`,output};
  return {succeeded:true,summary:`EasyEmail ${act} 执行成功`,output};
}

export async function drainQueuedCloudAppTasks(hub,storage,internalToken,env,cfg,workspace,sessionHeader=null) {
  if(!hub || !cfg) return 0;
  const hasTasks=storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").toArray().length>0;
  if(!hasTasks) return 0;
  let completedCount=0;
  for(let round=0;round<6;round++) {
    const rows=storage.sql.exec(
      "SELECT task_id,record_json FROM tasks WHERE state='queued' ORDER BY created_at_ms ASC LIMIT 16").toArray();
    const candidates=[];
    for(const row of rows) {
      try {
        const rec=JSON.parse(row.record_json);
        const pl=rec?.req?.payload;
        if(pl?.kind==='app_action' && ['easyemail','neuromail'].includes(String(pl.app_id||'').trim().toLowerCase()))
          candidates.push({taskId:row.task_id,action:pl.action,params:pl.params});
      } catch { /* ignore malformed */ }
    }
    if(!candidates.length) return completedCount;
    const signal=AbortSignal.timeout(15000);
    const cred=await getValidNaccountToken(storage,env?.ORCH_MASTER_SECRET,cfg,workspace,signal,sessionHeader);
    for(const item of candidates) {
      let outcome;
      if(!cred) {
        outcome={succeeded:false,summary:'当前工作区缺少有效 NAccount 委托令牌，请重新登录 Orchestrator。',output:null};
      } else {
        try {
          outcome=await runEasyEmailAction(cfg,env,cred.accessToken,item.taskId,item.action,item.params,signal);
        } catch(e) {
          outcome={succeeded:false,summary:`EasyEmail 委托调用失败：${e.message||'unavailable'}`,output:null};
        }
      }
      await hub.fetch(new Request('https://hub.internal/v1/internal/cloud-app-complete',{
        method:'POST',
        headers:{Authorization:`Bearer ${internalToken}`,'Content-Type':'application/json'},
        body:JSON.stringify({task_id:item.taskId,succeeded:outcome.succeeded,summary:outcome.summary,output:outcome.output||null}),
      }));
      completedCount++;
    }
  }
  return completedCount;
}

async function verifyRs256Jwt(token,issuer,signal) {
  if(typeof token!=='string' || token.length>8192) return null;
  const parts=token.split('.');
  if(parts.length!==3) return null;
  const header=decodeJwtJson(parts[0],1024), payload=decodeJwtJson(parts[1],4096), sig=decodeB64UrlBytes(parts[2],1024);
  if(!header || !payload || !sig || header.alg!=='RS256') return null;
  const nowMs=Date.now();
  let entry=jwksCache.get(issuer);
  const fetchJwks=async()=>{
    const res=await fetch(`${issuer}/.well-known/jwks.json`,{method:'GET',redirect:'manual',signal});
    const doc=await confirmedJson(res,signal,32*1024);
    if(!res.ok || !Array.isArray(doc?.keys)) return null;
    const next={fetchedAt:Date.now(),keys:doc.keys};
    jwksCache.set(issuer,next);
    return next;
  };
  if(!entry || nowMs-entry.fetchedAt>300000) entry=await fetchJwks();
  if(!entry) return null;
  let matches=entry.keys.filter(k=>k?.kty==='RSA' && (!header.kid || k.kid===header.kid));
  if(!matches.length && nowMs-entry.fetchedAt>5000) {
    entry=await fetchJwks();
    matches=entry?entry.keys.filter(k=>k?.kty==='RSA' && (!header.kid || k.kid===header.kid)):[];
  }
  const signed=enc.encode(`${parts[0]}.${parts[1]}`);
  for(const jwk of matches) {
    try {
      const cryptoKey=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
      if(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',cryptoKey,sig,signed)) return {header,payload};
    } catch { /* try next key */ }
  }
  return null;
}

export async function connectLoomDirect(req,env,cfg) {
  if(!env?.ACCOUNT_HUB || !cfg) return error('Loom 直连服务尚未配置。',503);
  const signal=AbortSignal.timeout(10000);
  try {
    const parsed=await readBoundedJson(req,signal,16*1024);
    if(parsed.status || !parsed.value || typeof parsed.value!=='object' || Array.isArray(parsed.value))
      return error('Loom 直连请求格式无效。',parsed.status||400);
    const {assertion,signature,profile}=parsed.value;
    const verified=await verifyRs256Jwt(assertion,cfg.issuer,signal);
    if(!verified) return error('NAccount 上行断言签名无效。',403);
    const {header,payload}=verified;
    const nowSec=Math.floor(Date.now()/1000);
    if(header.typ!=='loom-uplink+jwt' || payload.protocol!=='loom.uplink.v1' ||
        payload.iss!==cfg.issuer || payload.aud!==cfg.origin || payload.tokenType!=='loom_uplink' ||
        typeof payload.sub!=='string' || !payload.sub.trim() || payload.sub.length>255 ||
        typeof payload.loomId!=='string' || !/^loom-[a-f0-9]{64}$/.test(payload.loomId) ||
        typeof payload.label!=='string' || !payload.label.trim() || payload.label.length>100 ||
        typeof payload.jti!=='string' || !payload.jti.trim() || payload.jti.length>128 ||
        !Number.isSafeInteger(payload.bindingVersion) || payload.bindingVersion<=0 ||
        !Number.isSafeInteger(payload.enrollmentGeneration) || payload.enrollmentGeneration<=0 ||
        !Number.isSafeInteger(payload.exp) || payload.exp<=nowSec ||
        (Number.isSafeInteger(payload.nbf) && payload.nbf>nowSec+30))
      return error('NAccount 上行断言已过期或目标不匹配。',403);
    const rawPub=decodeBase64(payload.publicKey,32), rawSig=decodeBase64(signature,64);
    if(!rawPub || !rawSig || await loomIdForKey(rawPub)!==payload.loomId)
      return error('Loom 身份公钥或签名无效。',400);
    const edKey=await crypto.subtle.importKey('raw',rawPub,'Ed25519',false,['verify']);
    const bindMsg=enc.encode(JSON.stringify(['loom.uplink.v1','bind-ws',cfg.issuer,cfg.origin,payload.jti]));
    if(!await crypto.subtle.verify('Ed25519',edKey,rawSig,bindMsg))
      return error('Loom 通道绑定签名校验失败。',403);
    const owner=await digest(JSON.stringify([cfg.issuer,payload.sub]));
    const id=env.ACCOUNT_HUB.idFromName(owner), workspace=id.toString();
    const internalRes=await env.ACCOUNT_HUB.get(id).fetch(new Request(LOOM_CONNECT_INTERNAL_URL,{
      method:'POST',signal,headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        loomId:payload.loomId,label:payload.label,bindingVersion:payload.bindingVersion,
        enrollmentGeneration:payload.enrollmentGeneration,jti:payload.jti,expiresAtMs:payload.exp*1000,
        profile:profile && typeof profile==='object' && !Array.isArray(profile) ? profile : null,
      }),
    }));
    const ack=await confirmedJson(internalRes,signal,8192);
    if(!internalRes.ok || !ack?.nodeToken)
      return error(ack?.error||'无法完成 Loom 执行节点注册。',internalRes.status===409?409:503);
    const wsScheme=cfg.origin.startsWith('https://')?'wss://':'ws://';
    const hostPart=cfg.origin.replace(/^https?:\/\//,'');
    return json({
      protocol:'loom.uplink.v1',
      loomId:payload.loomId,
      workspace,
      wsUrl:`${wsScheme}${hostPart}/w/${workspace}/v1/nodes/ws`,
      catalogPublishUrl:`${cfg.origin}/w/${workspace}/v1/looms/${payload.loomId}/publish`,
      nodeToken:ack.nodeToken,
      bindingVersion:payload.bindingVersion,
      enrollmentGeneration:payload.enrollmentGeneration,
      state:'connected',
      canExecute:true,
    });
  } catch {
    return error('Loom 直连握手暂不可用，请稍后重试。',503);
  }
}

export async function handleInternalLoomConnect(storage,looms,hub,internalToken,workspace,body) {
  const now=Date.now();
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_connect_jti (
    jti TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL
  )`);
  storage.sql.exec('DELETE FROM orch_loom_connect_jti WHERE expires_at_ms <= ?',now);
  if(storage.sql.exec('SELECT 1 FROM orch_loom_connect_jti WHERE jti=?',body.jti).toArray().length>0)
    return error('上行断言不可重复使用。',409);
  storage.sql.exec('INSERT INTO orch_loom_connect_jti (jti,expires_at_ms) VALUES (?,?)',body.jti,body.expiresAtMs);

  const enrollRes=looms.enroll({
    loomId:body.loomId,label:body.label,bindingVersion:body.bindingVersion,
    enrollmentGeneration:body.enrollmentGeneration,lastEnrolledAt:now,
  });
  if(!enrollRes.ok) return enrollRes;
  looms.enableDirectCatalog(body.loomId);

  const codeRes=await hub.fetch(new Request('https://hub.internal/v1/pairing/codes',{
    method:'POST',headers:{Authorization:`Bearer ${internalToken}`,'Content-Type':'application/json'},
    body:JSON.stringify({label:body.label,ttl_secs:60}),
  }));
  if(!codeRes.ok) return error('无法签发内部节点配对码。',503);
  const {pairing_code}=await codeRes.json();
  const os=['windows','linux','macos','other'].includes(body.profile?.os)?body.profile.os:'other';
  const nodeProfile={
    node_id:body.loomId,
    display_name:body.label,
    os,
    tags:Array.isArray(body.profile?.tags)?Array.from(new Set([...body.profile.tags,'loom'])):['loom'],
    agents:[],
    apps:[{app_id:'loom',display_name:body.label,protocol:'loom_http',healthy:true}],
    workspaces:[],
    lan:{lan_segment_id:'naccount-uplink',local_ips:[],peer_probe_port:null,project_origin_id:null},
    metrics:{cpu_usage_pct:5.0,free_mem_mib:8192,free_disk_gib:64,active_tasks:0,max_concurrency:4},
    online:false,
    last_heartbeat_ms:now,
  };
  const pairRes=await hub.fetch(new Request('https://hub.internal/v1/pairing/complete',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({pairing_code,profile:nodeProfile}),
  }));
  if(!pairRes.ok) return error('无法激活 Loom 执行节点。',503);
  const paired=await pairRes.json();
  return json({loomId:body.loomId,workspace,nodeToken:paired.node_token});
}
