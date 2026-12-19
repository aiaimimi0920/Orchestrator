// Offline synthetic consumer (`createBindingAudit`) plus re-exports for S2S status verification.
import {decodeBase64,digest,random} from './identity.mjs';
export {
  BINDING_SUSPEND_URL,BINDING_TOMBSTONE_URL,ENROLLED_LOOMS_URL,
  queryBindingStatus,reconcileWorkspaceBindings,
} from './enrollment.mjs';

const purpose='orch.synthetic.binding-status.v1';
const fields=['issuer','audience','nonce','subject','loomId','bindingVersion','enrollmentGeneration','status','checkedAtMs','validUntilMs'];
const exact=(o,keys)=>o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
const positive=n=>Number.isSafeInteger(n) && n>0;
const loopback=s=>typeof s==='string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(s) && new URL(s).origin===s;
const unknown=reason=>({observation:'unconfirmed',reason});

// `storage` must belong to the already selected AccountHub; `owner` is its
// trusted pre-idFromName digest of [issuer,subject], never a request selector.
// `probe` is an injected synthetic responder, not a production transport.
export function createBindingAudit(storage,options) {
  if(!options) return {check:async()=>unknown('disabled')};
  const {issuer,audience,owner,key,probe,timeoutMs=1000}=options;
  if(!loopback(issuer) || !loopback(audience) || !/^[\w-]{43}$/.test(owner) ||
      key?.type!=='public' || key.algorithm?.name!=='Ed25519' || !key.usages.includes('verify') ||
      typeof probe!=='function' || !positive(timeoutMs) || timeoutMs>10000) throw Error('invalid synthetic binding audit configuration');

  const sql=(s,...args)=>storage.sql.exec(s,...args);
  const row=(s,...args)=>sql(s,...args).toArray()[0];
  sql(`CREATE TABLE IF NOT EXISTS orch_synthetic_revocation_audit (
    owner_hash TEXT NOT NULL, loom_id TEXT NOT NULL, binding_version INTEGER NOT NULL,
    checked_at_ms INTEGER NOT NULL, PRIMARY KEY(owner_hash,loom_id))`);
  const enrolled=id=>row('SELECT binding_version,enrollment_generation FROM orch_loom_registry WHERE loom_id=?',id);
  const tombstone=id=>row('SELECT binding_version FROM orch_synthetic_revocation_audit WHERE owner_hash=? AND loom_id=?',owner,id);
  const revoked=r=>({observation:'revoked',bindingVersion:r.binding_version});
  const pending=new Map();

  async function check(loomId) {
    if(typeof loomId!=='string' || !/^loom-[0-9a-f]{64}$/.test(loomId)) return unknown('invalid_instance');
    const previous=tombstone(loomId);
    if(previous) return revoked(previous);
    const initial=enrolled(loomId);
    if(!initial) return unknown('not_enrolled');
    const nonce=random(),start=Date.now(),end=start+timeoutMs;
    pending.set(loomId,nonce);
    const ctrl=new AbortController();
    let timer;
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{ctrl.abort();reject(Error('timeout'));},timeoutMs);});
    try {
      const envelope=await Promise.race([deadline,probe({loomId,audience,nonce},ctrl.signal)]);
      if(!exact(envelope,['receipt','signature']) || !exact(envelope.receipt,fields)) return unknown('invalid_receipt');
      const r=envelope.receipt,s=envelope.signature;
      if(r.issuer!==issuer || r.audience!==audience || r.loomId!==loomId || r.nonce!==nonce ||
          typeof r.subject!=='string' || !r.subject.trim() || r.subject.length>255 ||
          ![r.bindingVersion,r.enrollmentGeneration,r.checkedAtMs,r.validUntilMs].every(positive) ||
          !['active','denied','revoked'].includes(r.status) || r.checkedAtMs<start || r.checkedAtMs>Date.now() ||
          r.validUntilMs<=r.checkedAtMs || r.validUntilMs-r.checkedAtMs>30000) return unknown('invalid_receipt');
      const sigBytes=decodeBase64(s,64);
      if(!sigBytes) return unknown('invalid_receipt');
      const signed=new TextEncoder().encode(JSON.stringify([purpose,...fields.map(k=>r[k])]));
      if(!await crypto.subtle.verify('Ed25519',key,sigBytes,signed) ||
          await digest(JSON.stringify([issuer,r.subject]))!==owner) return unknown('unverified');
      return storage.transactionSync(()=>{
        const prior=tombstone(loomId);
        if(prior) return revoked(prior); // Late active cannot undo a durable fact.
        const now=Date.now(),current=enrolled(loomId);
        if(now>=end || now>=r.validUntilMs || now<r.checkedAtMs) return unknown('expired');
        if(!current) return unknown('not_enrolled');
        if(r.status==='revoked') {
          if(r.bindingVersion<=current.binding_version || r.enrollmentGeneration<current.enrollment_generation)
            return unknown('stale_binding');
          sql('INSERT INTO orch_synthetic_revocation_audit VALUES (?,?,?,?)',owner,loomId,r.bindingVersion,r.checkedAtMs);
          return revoked({binding_version:r.bindingVersion});
        }
        if(pending.get(loomId)!==nonce || current.binding_version!==initial.binding_version || current.enrollment_generation!==initial.enrollment_generation ||
            r.bindingVersion!==current.binding_version || r.enrollmentGeneration!==current.enrollment_generation)
          return unknown('stale_binding');
        // Point-in-time evidence, never cached as permission to read/write.
        return {observation:r.status==='active'?'active_observed':'denied_observed'};
      });
    } catch {
      // Verification, transport and storage failures cannot create a positive
      // observation or synthesize a revocation. Do not log upstream payloads.
      return unknown(ctrl.signal.aborted?'timeout':'unavailable');
    } finally {
      clearTimeout(timer);
      if(pending.get(loomId)===nonce) pending.delete(loomId);
    }
  }
  return {check:async id=>{
    try {return await check(id);} catch {return unknown('storage_unavailable');}
  }};
}
