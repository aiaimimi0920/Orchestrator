import {decodeBase64,digest,error,loomIdForKey,validHandle} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {normalizeLoomCatalog} from './loom-registry.mjs';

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

export async function receiveReceiptQuery(req,registry,workspace,loomId) {
  const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),RECEIPT_LIMIT);
  if(status) return error('回执请求无效。',status);
  if(!hasExactKeys(value,RECEIPT_KEYS) ||
      ![value.bindingVersion,value.enrollmentGeneration,value.catalogRevision].every(positive) ||
      !validHandle(value.submissionDigest)) return error('回执请求无效。',400);
  const signed=JSON.stringify(['loom.catalog.receipt.v1',new URL(req.url).origin,workspace,loomId,
    value.bindingVersion,value.enrollmentGeneration,value.catalogRevision,value.submissionDigest]);
  if(!await verifyInstallation(value,loomId,signed)) return error('未确认回执。',404);
  return registry.lookupReceipt(loomId,value);
}

export async function receiveCatalog(req,registry,workspace,loomId) {
  const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),CATALOG_LIMIT);
  if(status) return error('目录请求无效。',status);
  if(!hasExactKeys(value,PUBLISH_KEYS) ||
      !positive(value.bindingVersion) || !positive(value.enrollmentGeneration)) return error('目录信封无效。',400);
  const {catalog,bindingVersion,enrollmentGeneration}=value;
  if(catalog?.protocol!=='loom.domain_catalog.v1' || catalog.loomId!==loomId ||
      !positive(catalog.catalogRevision) || !positive(catalog.publishedAtMs)) return error('目录版本无效。',400);
  const now=Date.now(), clean=normalizeLoomCatalog(loomId,catalog,now);
  if(!clean || !projected(catalog,clean) || !validCatalogTopology(clean.hosts)) return error('目录资源无效。',400);
  const signed=JSON.stringify(['loom.catalog.publish.v1',new URL(req.url).origin,workspace,loomId,
    bindingVersion,enrollmentGeneration,catalog]);
  const verified=await verifyInstallation(value,loomId,signed);
  if(verified===null) return error('签名编码无效。',400);
  if(!verified) return error('目录签名无效。',403);
  const submissionDigest=await digest(signed);
  return registry.recordCatalog(loomId,catalog,now,{bindingVersion,enrollmentGeneration,submissionDigest},clean);
}
