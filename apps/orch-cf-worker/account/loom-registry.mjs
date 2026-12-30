import {error,json} from './identity.mjs';

const LOOM_ID_RE=/^loom-[a-f0-9]{64}$/;
export const validComputeEpoch=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const LEASE_MS=300000;
// Same half-open interval as the WASM MCP read in src/storage/looms.rs.
const leaseCurrent=(start,now)=>Number.isSafeInteger(start) && start>0 && start<=now && start>now-LEASE_MS;
const FORBIDDEN_KEYS=new Set(['publicKey','subject','ticket','signature','node_token','admin_token',
  'credential_value','secret_payload','access_token','refresh_token','grant_id','grantId']);
const cleanText=(value,max)=>{
  if(typeof value!=='string') return null;
  const trimmed=value.trim();
  if(!trimmed || trimmed.length>max || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
};
function containsForbiddenKey(value,depth=0) {
  if(value===null || typeof value!=='object') return false;
  if(depth>8) return true;
  if(Array.isArray(value)) {
    for(let i=0;i<value.length;i++) if(containsForbiddenKey(value[i],depth+1)) return true;
    return false;
  }
  for(const k in value) {
    if(!Object.hasOwn(value,k)) continue;
    if(FORBIDDEN_KEYS.has(k) || containsForbiddenKey(value[k],depth+1)) return true;
  }
  return false;
}
function normalizeApp(app) {
  if(!app || typeof app!=='object' || Array.isArray(app)) return null;
  const appId=cleanText(app.appId,64), displayName=cleanText(app.displayName,100);
  if(!appId || !displayName || (app.connected!==undefined && typeof app.connected!=='boolean')) return null;
  const executionState=app.executionState===null || app.executionState===undefined
    ? null : cleanText(app.executionState,40);
  if(app.executionState!==null && app.executionState!==undefined && !executionState) return null;
  return {appId,displayName,connected:Boolean(app.connected),executionState,canExecute:false};
}
function normalizeConnection(conn) {
  if(!conn || typeof conn!=='object' || Array.isArray(conn)) return null;
  const kind=cleanText(conn.kind,40);
  const state=cleanText(conn.state,40);
  if(!kind || !state || (conn.online!=null && typeof conn.online!=='boolean')) return null;
  const normalizedKind=['local','device_session'].includes(kind)?kind:'unknown';
  // Unrecognized connection kinds never claim persistent online status or execution capability.
  const online=normalizedKind==='unknown' ? null : (typeof conn.online==='boolean' ? conn.online : null);
  return {kind:normalizedKind,state,online,canExecute:false};
}
function normalizeHost(host) {
  if(!host || typeof host!=='object' || Array.isArray(host)) return null;
  const hostId=cleanText(host.hostId,128), name=cleanText(host.name,100), kind=cleanText(host.kind,40);
  const identityScope=host.identityScope==='loom_installation' ? 'loom_installation' :
    host.identityScope==='registry_record' ? 'registry_record' : null;
  if(!hostId || !name || !kind || !identityScope || !Array.isArray(host.apps) || !Array.isArray(host.connections) ||
      host.apps.length>64 || host.connections.length>16 || typeof host.isLocal!=='boolean' ||
      typeof host.enabled!=='boolean' || (host.online!=null && typeof host.online!=='boolean')) return null;
  const apps=[], connections=[];
  for(const app of host.apps) {const parsed=normalizeApp(app); if(!parsed) return null; apps.push(parsed);}
  for(const conn of host.connections) {const parsed=normalizeConnection(conn); if(!parsed) return null; connections.push(parsed);}
  const hasEpoch=Object.hasOwn(host,'computeEpoch');
  if(hasEpoch && (host.isLocal || identityScope!=='registry_record' || !apps.some(a=>a.appId==='otter') ||
      !validComputeEpoch(host.computeEpoch))) return null;
  const online=typeof host.online==='boolean' ? host.online : null;
  const lastSeenAt=host.lastSeenAt===null || host.lastSeenAt===undefined ? null :
    (Number.isSafeInteger(host.lastSeenAt) && host.lastSeenAt>0 ? host.lastSeenAt : -1);
  if(lastSeenAt===-1) return null;
  return {hostId,identityScope,name,kind,isLocal:Boolean(host.isLocal),enabled:Boolean(host.enabled),
    online,lastSeenAt,apps,connections,canExecute:false,...(hasEpoch?{computeEpoch:host.computeEpoch}:{})};
}
export function normalizeLoomCatalog(loomId,raw,now=Date.now()) {
  if(typeof loomId!=='string' || !LOOM_ID_RE.test(loomId) || !raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  if(containsForbiddenKey(raw) || (raw.loomId!==undefined && raw.loomId!==loomId)) return null;
  const isHierarchyV3=raw.schemaVersion===3 && raw.model==='host_to_apps';
  const isCatalogV1=raw.protocol==='loom.domain_catalog.v1' && (raw.loomId===undefined || raw.loomId===loomId);
  if((!isHierarchyV3 && !isCatalogV1) || !Array.isArray(raw.hosts) || raw.hosts.length>128) return null;
  const catalogRevision=raw.catalogRevision ?? 1;
  const publishedAtMs=raw.publishedAtMs ?? now;
  if(!Number.isSafeInteger(catalogRevision) || catalogRevision<=0 ||
      !Number.isSafeInteger(publishedAtMs) || publishedAtMs<=0 || publishedAtMs>now) return null;
  const hosts=[];
  for(const host of raw.hosts) {const parsed=normalizeHost(host); if(!parsed) return null; hosts.push(parsed);}
  return {protocol:'loom.domain_catalog.v1',loomId,catalogRevision,publishedAtMs,hosts};
}

// Deliberately separate from Rust's nodes, credentials, alarms and execution.
// This is only verified enrollment metadata and read-only catalog state in the account's existing SQLite DO.
export class LoomRegistry {
  constructor(storage) {this.storage=storage;this.ready=false;this.tombstoneReady=false;}
  hasDirectTable() {
    return this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_loom_direct'").toArray().length>0;
  }
  hasTombstone(loomId) {
    const sql=this.storage.sql;
    const exists=this.tombstoneReady || (sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_binding_tombstone'").toArray().length>0 && (this.tombstoneReady=true));
    if(!exists) return null;
    return sql.exec('SELECT binding_version,enrollment_generation,revoked_at_ms FROM orch_binding_tombstone WHERE loom_id=?',
      loomId).toArray()[0]||null;
  }
  enrolledIds() {
    const sql=this.storage.sql;
    const exists=this.ready || sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_loom_registry'").toArray().length>0;
    if(!exists) return json({loomIds:[]});
    return json({loomIds:sql.exec('SELECT loom_id FROM orch_loom_registry ORDER BY loom_id').toArray().map(r=>r.loom_id)});
  }
  recordTombstone(record) {
    const fields=['loomId','bindingVersion','enrollmentGeneration','revokedAtMs','checkedAtMs'];
    if(!record || Array.isArray(record) || Object.keys(record).length!==fields.length ||
        !fields.every(k=>Object.hasOwn(record,k)) || typeof record.loomId!=='string' || !LOOM_ID_RE.test(record.loomId) ||
        ![record.bindingVersion,record.enrollmentGeneration,record.revokedAtMs,record.checkedAtMs].every(v=>Number.isSafeInteger(v) && v>0) ||
        record.bindingVersion<2) return error('撤销回执无效。',400);
    return this.storage.transactionSync(()=>{
      const sql=this.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS orch_binding_tombstone (
        loom_id TEXT PRIMARY KEY, binding_version INTEGER NOT NULL, enrollment_generation INTEGER NOT NULL,
        revoked_at_ms INTEGER NOT NULL, checked_at_ms INTEGER NOT NULL
      )`);
      this.tombstoneReady=true;
      const prior=sql.exec('SELECT binding_version,enrollment_generation FROM orch_binding_tombstone WHERE loom_id=?',record.loomId).toArray()[0];
      const hasReg=this.ready || sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_loom_registry'").toArray().length>0;
      const reg=hasReg?sql.exec('SELECT binding_version,enrollment_generation FROM orch_loom_registry WHERE loom_id=?',record.loomId).toArray()[0]:null;
      if(reg && (record.bindingVersion<=reg.binding_version || record.enrollmentGeneration<reg.enrollment_generation))
        return error('撤销回执版本低于当前登记。',409);
      if(!prior || prior.binding_version<record.bindingVersion || prior.enrollment_generation<record.enrollmentGeneration) {
        sql.exec(`INSERT INTO orch_binding_tombstone (loom_id,binding_version,enrollment_generation,revoked_at_ms,checked_at_ms)
          VALUES (?,?,?,?,?) ON CONFLICT(loom_id) DO UPDATE SET binding_version=excluded.binding_version,
          enrollment_generation=excluded.enrollment_generation,revoked_at_ms=excluded.revoked_at_ms,checked_at_ms=excluded.checked_at_ms`,
        record.loomId,record.bindingVersion,record.enrollmentGeneration,record.revokedAtMs,record.checkedAtMs);
      }
      if(hasReg) {
        if(this.hasDirectTable()) sql.exec('DELETE FROM orch_loom_direct WHERE loom_id=?',record.loomId);
        sql.exec('DELETE FROM orch_loom_receipt WHERE loom_id=?',record.loomId);
        sql.exec('DELETE FROM orch_loom_catalog_access WHERE loom_id=?',record.loomId);
        sql.exec('DELETE FROM orch_loom_catalog WHERE loom_id=?',record.loomId);
        sql.exec('DELETE FROM orch_loom_registry WHERE loom_id=?',record.loomId);
      }
      return json({revoked:true,bindingVersion:record.bindingVersion});
    });
  }
  suspendDenied(loomId) {
    if(typeof loomId!=='string' || !LOOM_ID_RE.test(loomId)) return error('无效 Loom ID。',400);
    return this.storage.transactionSync(()=>{
      const sql=this.storage.sql;
      const hasReg=this.ready || sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_loom_registry'").toArray().length>0;
      if(hasReg) {
        sql.exec('DELETE FROM orch_loom_receipt WHERE loom_id=?',loomId);
        sql.exec('DELETE FROM orch_loom_catalog WHERE loom_id=?',loomId);
        sql.exec('UPDATE orch_loom_catalog_access SET enabled=0 WHERE loom_id=?',loomId);
      }
      return json({suspended:true});
    });
  }
  schema() {
    if(this.ready) return;
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_registry (
      loom_id TEXT PRIMARY KEY, label TEXT NOT NULL, binding_version INTEGER NOT NULL,
      enrollment_generation INTEGER NOT NULL, last_enrolled_at INTEGER NOT NULL
    )`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_catalog (
      loom_id TEXT PRIMARY KEY, catalog_revision INTEGER NOT NULL,
      published_at_ms INTEGER NOT NULL, catalog_json TEXT NOT NULL
    )`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_catalog_access (
      loom_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL
    )`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_receipt (
      loom_id TEXT PRIMARY KEY, binding_version INTEGER NOT NULL, generation INTEGER NOT NULL,
      revision INTEGER NOT NULL, digest TEXT NOT NULL
    )`);
  }
  enroll(record) {
    const fields=['loomId','label','bindingVersion','enrollmentGeneration','lastEnrolledAt'];
    if(!record || Array.isArray(record) || Object.keys(record).length!==fields.length ||
        !fields.every(k=>Object.hasOwn(record,k)) || typeof record.loomId!=='string' ||
        !LOOM_ID_RE.test(record.loomId) || typeof record.label!=='string' || !record.label.trim() ||
        record.label.length>100 || /[\u0000-\u001f\u007f]/.test(record.label) ||
        ![record.bindingVersion,record.enrollmentGeneration,record.lastEnrolledAt].every(v=>Number.isSafeInteger(v) && v>0) ||
        record.lastEnrolledAt>Date.now()) return error('登记元数据无效。',400);
    const res=this.storage.transactionSync(()=>{
      if(this.hasTombstone(record.loomId)) return error('该 Loom 绑定已在 NAccount 撤销。',409);
      this.schema();
      const previous=this.storage.sql.exec(
        'SELECT binding_version, enrollment_generation FROM orch_loom_registry WHERE loom_id = ?',record.loomId).toArray()[0];
      if(previous && (previous.enrollment_generation>record.enrollmentGeneration ||
          previous.binding_version>record.bindingVersion ||
          (previous.enrollment_generation===record.enrollmentGeneration && previous.binding_version!==record.bindingVersion)))
        return error('登记代际已过期，请申请新票据。',409);
      if(!previous || previous.enrollment_generation<record.enrollmentGeneration) {
        this.storage.sql.exec('DELETE FROM orch_loom_receipt WHERE loom_id=?',record.loomId);
        this.storage.sql.exec('DELETE FROM orch_loom_catalog_access WHERE loom_id=?',record.loomId);
        this.storage.sql.exec('DELETE FROM orch_loom_catalog WHERE loom_id=?',record.loomId);
        this.storage.sql.exec(`INSERT INTO orch_loom_registry
          (loom_id,label,binding_version,enrollment_generation,last_enrolled_at) VALUES (?,?,?,?,?)
          ON CONFLICT(loom_id) DO UPDATE SET label=excluded.label,binding_version=excluded.binding_version,
          enrollment_generation=excluded.enrollment_generation,last_enrolled_at=excluded.last_enrolled_at`,
        record.loomId,record.label,record.bindingVersion,record.enrollmentGeneration,record.lastEnrolledAt);
      }
      return json({registered:true});
    });
    this.ready=true;
    return res;
  }
  enableDirectCatalog(loomId) {
    this.schema();
    this.ready=true;
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orch_loom_direct (
      loom_id TEXT PRIMARY KEY, generation INTEGER NOT NULL
    )`);
    this.storage.sql.exec('INSERT OR REPLACE INTO orch_loom_catalog_access VALUES (?,1)',loomId);
    this.storage.sql.exec(`INSERT OR REPLACE INTO orch_loom_direct SELECT loom_id,enrollment_generation
      FROM orch_loom_registry WHERE loom_id=?`,loomId);
  }
  setAccess(loomId,generation,enabled) {
    const res=this.storage.transactionSync(()=>{
      if(this.hasTombstone(loomId)) return error('该 Loom 绑定已在 NAccount 撤销。',403);
      this.schema();
      const row=this.storage.sql.exec('SELECT enrollment_generation,last_enrolled_at FROM orch_loom_registry WHERE loom_id=?',loomId).toArray()[0];
      if(!row) return error('未登记。',404);
      if(row.enrollment_generation!==generation) return error('登记代际已变更。',409);
      const access=this.storage.sql.exec('SELECT enabled FROM orch_loom_catalog_access WHERE loom_id=?',loomId).toArray()[0];
      if(enabled && ((access && access.enabled!==1) || !leaseCurrent(row.last_enrolled_at,Date.now()))) return error('请重新登记。',409);
      this.storage.sql.exec('INSERT OR REPLACE INTO orch_loom_catalog_access VALUES (?,?)',loomId,Number(enabled));
      if(!enabled) {
        this.storage.sql.exec('DELETE FROM orch_loom_catalog WHERE loom_id=?',loomId);
        this.storage.sql.exec('DELETE FROM orch_loom_receipt WHERE loom_id=?',loomId);
      }
      return json({enabled});
    });
    this.ready=true;
    return res;
  }
  recordCatalog(loomId,rawCatalog,now=Date.now(),proof,preNormalized=null,liveBinding=false) {
    const normalized=preNormalized ?? normalizeLoomCatalog(loomId,rawCatalog,now);
    if(!normalized) return error('资源目录格式无效。',400);
    const res=this.storage.transactionSync(()=>{
      if(this.hasTombstone(loomId)) return error('该 Loom 绑定已在 NAccount 撤销。',403);
      this.schema();
      const reg=this.storage.sql.exec('SELECT binding_version,enrollment_generation,last_enrolled_at FROM orch_loom_registry WHERE loom_id = ?',loomId).toArray()[0];
      if(!reg) return error('未在当前工作区登记该 Loom。',404);
      if(!proof) return error('需要目录发布授权。',403);
      const access=this.storage.sql.exec('SELECT enabled FROM orch_loom_catalog_access WHERE loom_id=?',loomId).toArray()[0];
      if(reg.enrollment_generation!==proof.enrollmentGeneration || reg.binding_version!==proof.bindingVersion)
        return error('登记版本已变化。',409);
      if(access?.enabled!==1 || !leaseCurrent(reg.last_enrolled_at,now)) return error('目录发布未授权或已到期。',403);
      if(normalized.publishedAtMs<reg.last_enrolled_at) return error('目录快照早于本代登记。',409);
      const previous=this.storage.sql.exec(
        'SELECT catalog_revision,published_at_ms,catalog_json FROM orch_loom_catalog WHERE loom_id = ?',loomId).toArray()[0];
      const snapshot=JSON.stringify(normalized.hosts);
      if(previous?.catalog_revision===normalized.catalogRevision) {
        const receipt=this.storage.sql.exec('SELECT digest FROM orch_loom_receipt WHERE loom_id=?',loomId).toArray()[0];
        // The digest covers the original timestamp, even after the edge capped a fast clock.
        if(receipt && proof.submissionDigest && receipt.digest!==proof.submissionDigest) return error('同一修订的提交摘要不匹配。',409);
        const exactReplay=liveBinding && receipt && receipt.digest===proof.submissionDigest;
        if(previous.catalog_json!==snapshot || (!exactReplay && previous.published_at_ms!==normalized.publishedAtMs))
          return error('同一目录修订包含不同快照。',409);
      }
      if(previous && (previous.catalog_revision>normalized.catalogRevision || previous.published_at_ms>normalized.publishedAtMs))
        return error('资源目录修订代际已过期。',409);
      if(!previous || previous.catalog_revision<normalized.catalogRevision) {
        // Never extend a legacy grant, an expired lease or an idempotent replay.
        if(liveBinding && normalized.publishedAtMs<=now && now-normalized.publishedAtMs<30000 && this.hasDirectTable())
          this.storage.sql.exec(`UPDATE orch_loom_registry SET last_enrolled_at=? WHERE loom_id=?
            AND EXISTS (SELECT 1 FROM orch_loom_direct WHERE loom_id=? AND generation=?)`,
            normalized.publishedAtMs,loomId,loomId,reg.enrollment_generation);
        this.storage.sql.exec(`INSERT INTO orch_loom_catalog
          (loom_id,catalog_revision,published_at_ms,catalog_json) VALUES (?,?,?,?)
          ON CONFLICT(loom_id) DO UPDATE SET catalog_revision=excluded.catalog_revision,
          published_at_ms=excluded.published_at_ms,catalog_json=excluded.catalog_json`,
        loomId,normalized.catalogRevision,normalized.publishedAtMs,snapshot);
        if(proof.submissionDigest) this.storage.sql.exec('INSERT OR REPLACE INTO orch_loom_receipt VALUES (?,?,?,?,?)',
          loomId,reg.binding_version,reg.enrollment_generation,normalized.catalogRevision,proof.submissionDigest);
        else this.storage.sql.exec('DELETE FROM orch_loom_receipt WHERE loom_id=?',loomId);
      }
      return json({recorded:true,catalogRevision:normalized.catalogRevision});
    });
    this.ready=true;
    return res;
  }
  lookupReceipt(loomId,{bindingVersion,enrollmentGeneration,catalogRevision,submissionDigest}) {
    // No DDL, migration, backfill, lease refresh or catalog readback on lookup.
    if(this.hasTombstone(loomId)) return error('该 Loom 绑定已在 NAccount 撤销。',403);
    const sql=this.storage.sql,now=Date.now();
    const exists=this.ready || sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_loom_receipt'").toArray().length;
    const hit=exists && sql.exec(`SELECT 1 FROM orch_loom_receipt r
      JOIN orch_loom_registry g ON g.loom_id=r.loom_id AND g.binding_version=r.binding_version AND g.enrollment_generation=r.generation
      JOIN orch_loom_catalog_access a ON a.loom_id=r.loom_id AND a.enabled=1
      JOIN orch_loom_catalog c ON c.loom_id=r.loom_id AND c.catalog_revision=r.revision
      WHERE r.loom_id=? AND r.binding_version=? AND r.generation=? AND r.revision=? AND r.digest=?
      AND g.last_enrolled_at>? AND c.published_at_ms BETWEEN g.last_enrolled_at AND ?`,
      loomId,bindingVersion,enrollmentGeneration,catalogRevision,submissionDigest,now-LEASE_MS,now).toArray().length;
    return hit?json({recorded:true,catalogRevision}):error('未确认回执。',404);
  }
  list() {
    this.schema();
    this.ready=true;
    return json({looms:this.storage.sql.exec(`SELECT loom_id,label,binding_version,
      enrollment_generation,last_enrolled_at FROM orch_loom_registry ORDER BY last_enrolled_at DESC,loom_id`).toArray()
      .map(row=>({loomId:row.loom_id,label:row.label,bindingVersion:row.binding_version,
        enrollmentGeneration:row.enrollment_generation,lastEnrolledAt:row.last_enrolled_at,
        state:'registered',online:null,canExecute:false}))});
  }
  getResources(loomId,preview=false) {
    if(typeof loomId!=='string' || !LOOM_ID_RE.test(loomId)) return error('not found',404);
    this.schema();
    this.ready=true;
    const reg=this.storage.sql.exec(`SELECT loom_id,label,binding_version,enrollment_generation,
      last_enrolled_at FROM orch_loom_registry WHERE loom_id = ?`,loomId).toArray()[0];
    if(!reg) return error('not found',404);
    const permission=this.storage.sql.exec('SELECT enabled FROM orch_loom_catalog_access WHERE loom_id=?',loomId).toArray()[0];
    const now=Date.now(),expiresAt=reg.last_enrolled_at+LEASE_MS;
    if(permission && ![0,1].includes(permission.enabled)) return error('已保存的目录授权无效。',500);
    const accessState=permission?.enabled===0?'withdrawn':!leaseCurrent(reg.last_enrolled_at,now)?'expired':
      permission?.enabled===1?'allowed':'pending';
    const cat=accessState==='allowed' && this.storage.sql.exec(
      'SELECT catalog_revision,published_at_ms,catalog_json FROM orch_loom_catalog WHERE loom_id = ? AND published_at_ms BETWEEN ? AND ?',
      loomId,reg.last_enrolled_at,now).toArray()[0];
    let hosts=[];
    if(cat) {
      let stored;
      try {stored=JSON.parse(cat.catalog_json);} catch {return error('已保存的资源目录无效。',500);}
      const catalog=normalizeLoomCatalog(loomId,{protocol:'loom.domain_catalog.v1',loomId,
        catalogRevision:cat.catalog_revision,publishedAtMs:cat.published_at_ms,hosts:stored},now);
      if(!catalog) return error('已保存的资源目录无效。',500);
      hosts=catalog.hosts;
    }
    return json({
      protocol:'loom.domain_catalog.v1',
      loomId:reg.loom_id,
      label:reg.label,
      bindingVersion:reg.binding_version,
      enrollmentGeneration:reg.enrollment_generation,
      lastEnrolledAt:reg.last_enrolled_at,
      state:'registered',
      ...(preview?{catalogAccess:{state:accessState,expiresAt}}:{}),
      uplinkConnected:false,
      online:null,
      canExecute:false,
      catalogState:cat?'valid':'unavailable',
      catalogRevision:cat?cat.catalog_revision:null,
      publishedAtMs:cat?cat.published_at_ms:null,
      hosts,
    });
  }
}
