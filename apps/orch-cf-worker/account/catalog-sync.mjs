import {decodeBase64,digest,error,json,loomIdForKey,sha256Hex,validHandle} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {normalizeLoomCatalog,validComputeEpoch} from './loom-registry.mjs';

const positive=n=>Number.isSafeInteger(n) && n>0;
export const CATALOG_LIMIT=256*1024;
export const RECEIPT_LIMIT=1024;
const MAX_CACHED_KEYS=64;
const RECEIPT_KEYS=['bindingVersion','catalogRevision','enrollmentGeneration','publicKey','signature','submissionDigest'];
const PUBLISH_KEYS=['bindingVersion','catalog','enrollmentGeneration','publicKey','signature'];
const encoder=new TextEncoder();
const verifiedKeyCache=new Map();

function hasExactKeys(value,expected) {
  if(!value || typeof value!=='object' || Array.isArray(value)) return false;
  const keys=Object.keys(value);
  if(keys.length!==expected.length) return false;
  for(let i=0;i<expected.length;i++) if(!Object.hasOwn(value,expected[i])) return false;
  return true;
}

// Only projected fields go on the wire. Do not transport the entire local
// hierarchy (addresses, workflow details, or foreign LAN peers).
function projected(raw,normalized) {
  if(raw===null || typeof raw!=='object') return raw===normalized;
  if(normalized===null || typeof normalized!=='object' || Array.isArray(raw)!==Array.isArray(normalized)) return false;
  if(Array.isArray(raw)) {
    if(raw.length!==normalized.length) return false;
    for(let i=0;i<raw.length;i++) if(!projected(raw[i],normalized[i])) return false;
    return true;
  }
  for(const k in raw) {
    if(Object.hasOwn(raw,k) && (!Object.hasOwn(normalized,k) || !projected(raw[k],normalized[k]))) return false;
  }
  return true;
}

function validCatalogTopology(hosts) {
  let localCount=0;
  const hostIds=new Set();
  for(let i=0;i<hosts.length;i++) {
    const h=hosts[i];
    if(h.isLocal!==(h.identityScope==='loom_installation')) return false;
    if(h.isLocal && ++localCount>1) return false;
    if(hostIds.has(h.hostId)) return false;
    hostIds.add(h.hostId);
    const appIds=new Set();
    for(let j=0;j<h.apps.length;j++) {
      const appId=h.apps[j].appId;
      if(appIds.has(appId)) return false;
      appIds.add(appId);
    }
  }
  return localCount===1;
}

async function verifyInstallation(value,loomId,signed) {
  const signature=decodeBase64(value.signature,64);
  if(!signature) return null;
  let cached=typeof value.publicKey==='string' ? verifiedKeyCache.get(value.publicKey) : undefined;
  if(cached) {
    verifiedKeyCache.delete(value.publicKey);
    verifiedKeyCache.set(value.publicKey,cached);
  } else {
    const key=decodeBase64(value.publicKey,32);
    if(!key) return null;
    const derivedId=await loomIdForKey(key);
    if(derivedId!==loomId) return false;
    const publicKey=await crypto.subtle.importKey('raw',key,'Ed25519',false,['verify']);
    cached={loomId:derivedId,publicKey};
    if(verifiedKeyCache.size>=MAX_CACHED_KEYS) {
      verifiedKeyCache.delete(verifiedKeyCache.keys().next().value);
    }
    verifiedKeyCache.set(value.publicKey,cached);
  }
  if(cached.loomId!==loomId) return false;
  return crypto.subtle.verify('Ed25519',cached.publicKey,signature,encoder.encode(signed));
}

export async function receiveReceiptQuery(req,registry,workspace,loomId,requireLive=false) {
  const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),RECEIPT_LIMIT);
  if(status) return error('回执请求无效。',status);
  if(!hasExactKeys(value,RECEIPT_KEYS) ||
      ![value.bindingVersion,value.enrollmentGeneration,value.catalogRevision].every(positive) ||
      !validHandle(value.submissionDigest)) return error('回执请求无效。',400);
  if(requireLive && req.headers.get('X-Orch-Live-Binding')!==`${value.bindingVersion}:${value.enrollmentGeneration}`)
    return error('登记版本已变化。',409);
  const signed=JSON.stringify(['loom.catalog.receipt.v1',new URL(req.url).origin,workspace,loomId,
    value.bindingVersion,value.enrollmentGeneration,value.catalogRevision,value.submissionDigest]);
  if(!await verifyInstallation(value,loomId,signed)) return error('未确认回执。',404);
  return registry.lookupReceipt(loomId,value);
}

// Distinct signatures: local never accepts a host selector; Otter must name an
// explicitly shared child. Neither accepts caller-selected node IDs or profiles.
export const receiveLocalPair=(req,ctx,loomId)=>receiveManagedPair(req,ctx,loomId,'local');
export const receiveOtterPair=(req,ctx,loomId)=>receiveManagedPair(req,ctx,loomId,'otter');

function activeOtter(h,hostId,computeEpoch) {
  return h.isLocal===false && h.identityScope==='registry_record' && h.hostId===hostId && h.computeEpoch===computeEpoch &&
    h.apps.some(a=>a.appId==='otter' && a.connected && a.executionState==='idle') &&
    h.connections.some(c=>c.kind==='device_session' && c.online && c.state==='active');
}

async function receiveManagedPair(req,{workspace,looms,hub,internal,storage},loomId,scope) {
  const otter=scope==='otter',keys=['bindingVersion','enrollmentGeneration','timestamp','nonce','publicKey','signature'];
  if(otter) keys.push('hostId','computeEpoch');
  const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),RECEIPT_LIMIT);
  if(status || !hasExactKeys(value,keys)) return error('计算接入请求无效。',status||400);
  const {bindingVersion:b,enrollmentGeneration:g,timestamp,nonce,hostId,computeEpoch}=value;
  if(otter && !validComputeEpoch(computeEpoch)) return error('设备计算授权代次无效。',400);
  if(otter && (typeof hostId!=='string' || !hostId || hostId.trim()!==hostId || hostId.length>128 || /[\u0000-\u001f\u007f]/.test(hostId)))
    return error('设备标识无效。',400);
  if(![b,g,timestamp].every(positive) || !validHandle(nonce) || Math.abs(Date.now()-timestamp)>30000 ||
      req.headers.get('X-Orch-Live-Binding')!==`${b}:${g}`) return error('计算接入授权失效。',403);
  const signed=JSON.stringify([`loom.${scope}-pair.v1`,new URL(req.url).origin,workspace,loomId,b,g,...(otter?[hostId,computeEpoch]:[]),timestamp,nonce]);
  if(!await verifyInstallation(value,loomId,signed)) return error('计算接入签名无效。',403);
  const currentHost=async()=>{
    const catalog=await looms.getResources(loomId).json();
    const hosts=catalog.hosts?.filter(h=>otter?activeOtter(h,hostId,computeEpoch):h.isLocal && h.identityScope==='loom_installation');
    if(catalog.loomId!==loomId || catalog.bindingVersion!==b || catalog.enrollmentGeneration!==g || hosts?.length!==1 ||
        !hosts[0].enabled || !hosts[0].online || catalog.catalogState!=='valid') return null;
    return {host:hosts[0],revision:catalog.catalogRevision};
  };
  const current=await currentHost();
  if(!current) return error('计算设备目录无效。',409);
  const headers={Authorization:`Bearer ${internal}`,'Content-Type':'application/json'};
  const url='https://hub.internal/v1/builds';
  const list=await hub.fetch(new Request(url,{headers}));
  if(!list.ok) return error('计算资源不可用。',503);
  const target=(await list.json()).loom_targets.find(t=>t.loom_id===loomId && t.host_id===current.host.hostId &&
    t.binding_version===b && t.enrollment_generation===g && t.catalog_revision===current.revision &&
    t.available && Date.now()<t.compute_until);
  if(!target || Math.abs(Date.now()-timestamp)>30000) return error('计算设备目录已过期。',409);
  const sql=storage.sql;
  sql.exec('CREATE TABLE IF NOT EXISTS orch_local_pair_nonce (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
  sql.exec('DELETE FROM orch_local_pair_nonce WHERE expires < ?',Date.now());
  if(!sql.exec('INSERT OR IGNORE INTO orch_local_pair_nonce SELECT ?,? WHERE (SELECT count(*) FROM orch_local_pair_nonce)<512 RETURNING nonce',
      nonce,timestamp+30000).toArray().length) return error('计算接入请求已使用。',409);
  const r=await hub.fetch(new Request(url,{method:'POST',headers,body:JSON.stringify({action:'pair_loom',id:target.id,epoch:target.epoch})}));
  if(!r.ok) return error('请核对已有执行器或交接任务。',409);
  const {node_id:nodeId,pairing_code:pairingCode,expires_at_ms:expiresAt}=await r.json();
  if(nodeId!==target.node_id || !/^orch-loom-[a-f0-9]{64}$/.test(nodeId) || !/^orch_loom_[a-f0-9]{48}$/.test(pairingCode) ||
      !positive(expiresAt)) return error('接入回执无效。',503);
  // Only this signed path can move the freshly issued code into a managed
  // namespace. Rust consumes that exact key once; a manual code never matches.
  const key='cloud:'+await sha256Hex(encoder.encode(`${nodeId}:${pairingCode}`));
  // Sharing can be withdrawn and re-enabled while the Hub request is in flight.
  if(otter && !await currentHost()) return error('计算设备目录已变更。',409);
  if(!sql.exec(`UPDATE pairing_codes SET code=code||':'||? WHERE code=? AND label='loom'
    AND expires_at_ms=? AND expires_at_ms>? RETURNING 1 AS ok`,scope,key,expiresAt,Date.now()).toArray().length)
    return error('计算接入码未确认。',503);
  return json({nodeId,pairingCode,expiresAt});
}

export async function receiveCatalog(req,registry,workspace,loomId,verifiedBinding=null) {
  const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),CATALOG_LIMIT);
  if(status) return error('目录请求无效。',status);
  if(!hasExactKeys(value,PUBLISH_KEYS) ||
      !positive(value.bindingVersion) || !positive(value.enrollmentGeneration)) return error('目录信封无效。',400);
  const {catalog,bindingVersion,enrollmentGeneration}=value;
  if(catalog?.protocol!=='loom.domain_catalog.v1' || catalog.loomId!==loomId ||
      !positive(catalog.catalogRevision) || !positive(catalog.publishedAtMs)) return error('目录版本无效。',400);
  // A live machine proof may lead edge time by at most the pairing window.
  // Verify the original signed fields; never persist a future lease or timestamp.
  const now=Date.now(), clean=normalizeLoomCatalog(loomId,catalog,now+(verifiedBinding?30000:0));
  if(!clean || !projected(catalog,clean) || !validCatalogTopology(clean.hosts)) return error('目录资源无效。',400);
  const signed=JSON.stringify(['loom.catalog.publish.v1',new URL(req.url).origin,workspace,loomId,
    bindingVersion,enrollmentGeneration,catalog]);
  const verified=await verifyInstallation(value,loomId,signed);
  if(verified===null) return error('签名编码无效。',400);
  if(!verified) return error('目录签名无效。',403);
  const submissionDigest=await digest(signed);
  if(verifiedBinding && verifiedBinding!==`${bindingVersion}:${enrollmentGeneration}`) return error('登记版本已变化。',409);
  clean.publishedAtMs=Math.min(clean.publishedAtMs,now);
  return registry.recordCatalog(loomId,catalog,now,{bindingVersion,enrollmentGeneration,submissionDigest},clean,!!verifiedBinding);
}
