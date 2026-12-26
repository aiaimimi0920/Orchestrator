import {error,json} from './identity.mjs';

const invalid=()=>error('恢复参数无效。',400);
const expired=()=>error('恢复请求已失效，请重新发起。',410);
const conflict=()=>error('设备仍在连接、有未结束任务或已有恢复请求。',409);
const isUuid=value=>typeof value==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

// A browser bookmark is not a credential, a launch API or evidence of ownership.
// Reconstruct it from an allowlisted path; never persist arbitrary URLs or query strings.
export function sessionLink(id,input) {
  if(typeof input!=='string' || input.length>512) return null;
  if(!input) return '';
  let url;
  try {url=new URL(input);} catch {return null;}
  const [,route,thread,...rest]=url.pathname.split('/');
  if(url.username || url.password || url.hash || rest.length || !isUuid(thread)) return null;
  if(id.startsWith('orch-cloud-codex_cloud-') && url.origin==='https://chatgpt.com' && route==='local' && !url.search)
    return `${url.origin}/local/${thread}`;
  if(id.startsWith('orch-cloud-muse_vm-') && url.origin==='https://muse.ai' && route==='thread' && !url.search)
    return `${url.origin}/thread/${thread}`;
  const project=id.match(/^orch-cloud-antigravity_remote-[a-f0-9]{32}-(.+)$/)?.[1];
  if(project && project.toLowerCase()!=='outside-of-project' && url.origin==='https://antigravity.google.com' &&
    route==='remote' && url.searchParams.getAll('project').length===1 && url.searchParams.get('project')===project)
    return `${url.origin}/remote/${thread}?project=${encodeURIComponent(project)}`;
  return null;
}

export class CloudRecovery {
  constructor(storage) {
    this.storage=storage;
    this.sql=storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_recovery(
      id TEXT PRIMARY KEY REFERENCES nodes(node_id) ON DELETE CASCADE, attempt TEXT NOT NULL,
      expires INTEGER NOT NULL, previous TEXT NOT NULL, stamp INTEGER NOT NULL, candidate TEXT,
      pin TEXT, tries INTEGER DEFAULT 0, approved INTEGER DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_origins(
      id TEXT PRIMARY KEY REFERENCES nodes(node_id) ON DELETE CASCADE, link TEXT, rotated INTEGER)`);
  }
  one(query,...args) {return this.sql.exec(query,...args).toArray()[0];}
  expire() {this.sql.exec('DELETE FROM orch_recovery WHERE expires<=?',Date.now());}
  cancel(id) {this.sql.exec('DELETE FROM orch_recovery WHERE id=?',id);}
  pending(id,now) {return !!this.one('SELECT 1 FROM orch_recovery WHERE id=? AND expires>?',id,now);}
  // No yield from the final state check through token rotation. A new VM must
  // never inherit an approved task or service an old, unfinished artifact upload.
  available(id,now) {
    return this.one(`SELECT token_sha256,updated_at_ms FROM nodes WHERE node_id=? AND online=0
      AND NOT EXISTS(SELECT 1 FROM node_sessions WHERE node_id=?)
      AND NOT EXISTS(SELECT 1 FROM orch_standby WHERE id=? AND
        ((mode IN ('active','standby') AND seen>?) OR (mode='waking' AND deadline>?)))
      AND NOT EXISTS(SELECT 1 FROM tasks WHERE state NOT IN ('succeeded','failed','cancelled')
        AND (assigned_node_id=? OR json_extract(record_json,'$.req.pinned_node_id')=?))`,id,id,id,now-45000,now,id,id);
  }
  handle(v,owner,candidate,now) {
    const {node_id:id,action,attempt}=v;
    const only=(...keys)=>Object.keys(v).every(k=>['action','node_id',...keys].includes(k));
    if(owner && action==='bind_session' && only('link')) {
      const link=sessionLink(id,v.link);
      if(link===null) return error('请使用对应服务商的原会话链接，并核对项目 ID。',400);
      this.sql.exec('INSERT INTO orch_origins(id,link) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET link=excluded.link',id,link);
      return json({link});
    }
    if(owner && action==='recover' && only()) {
      this.expire();
      const node=this.available(id,now);
      if(!node || this.pending(id,now)) return conflict();
      if(this.one('SELECT count(*) AS n FROM orch_recovery').n>=12) return error('待恢复设备过多。',429);
      const nonce=crypto.randomUUID(),expires=now+600000;
      this.sql.exec('INSERT INTO orch_recovery(id,attempt,expires,previous,stamp) VALUES(?,?,?,?,?)',id,nonce,expires,node.token_sha256,node.updated_at_ms);
      return json({attempt:nonce,expires_at_ms:expires});
    }
    const resume=owner && action==='continue_recovery' && only();
    if(!resume && !isUuid(attempt)) return invalid();
    const row=this.one('SELECT * FROM orch_recovery WHERE id=? AND expires>?',id,now);
    if(!row || (!resume && row.attempt!==attempt)) return expired();
    if(owner && action==='cancel_recovery' && only('attempt')) {
      this.cancel(id);return json({cancelled:true});
    }
    const node=this.available(id,now);
    if(!node || node.token_sha256!==row.previous || node.updated_at_ms!==row.stamp) {
      this.cancel(id);return conflict();
    }
    if(resume) return json({attempt:row.attempt,expires_at_ms:row.expires,approved:!!row.approved,claimed:!!row.candidate});
    if(owner && action==='confirm_recovery' && only('attempt','pin')) {
      if(typeof v.pin!=='string' || !/^[0-9]{8}$/.test(v.pin)) return invalid();
      if(!row.pin || row.approved) return error('未收到新的设备码，请检查云端会话。',409);
      if(v.pin!==row.pin) {
        if(row.tries>=2) {this.cancel(id);return expired();}
        this.sql.exec('UPDATE orch_recovery SET tries=tries+1 WHERE id=?',id);
        return error('设备码不匹配，请核对新环境。',409);
      }
      this.sql.exec('UPDATE orch_recovery SET approved=1 WHERE id=?',id);
      return json({approved:true});
    }
    if(owner || action!=='restore' || !candidate || !only('attempt','token') || candidate===row.previous) return invalid();
    if(!row.candidate) {
      const pin=String(crypto.getRandomValues(new Uint32Array(1))[0]%100000000).padStart(8,'0');
      this.sql.exec('UPDATE orch_recovery SET candidate=?,pin=? WHERE id=?',candidate,pin,id);
      return json({pin});
    }
    if(candidate!==row.candidate) return conflict();
    if(!row.approved) return json({pin:row.pin});
    this.storage.transactionSync(()=>{
      this.sql.exec('UPDATE nodes SET token_sha256=?,updated_at_ms=? WHERE node_id=?',candidate,now,id);
      this.sql.exec('INSERT INTO orch_origins(id,rotated) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET rotated=excluded.rotated',id,now);
      this.sql.exec('DELETE FROM orch_standby WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_launchers WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_projects WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_sync WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_blocks WHERE id=?',id);
      this.sql.exec(`UPDATE orch_returns SET failure='unavailable' WHERE node=? AND (size IS NULL OR next*393216<size)`,id);
      this.cancel(id);
    });
    return json({restored:true});
  }
}
