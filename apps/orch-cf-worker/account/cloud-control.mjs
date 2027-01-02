import {error,json,decodeBase64} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {resumeAdapter} from './cloud-providers.mjs';
import {CloudRecovery} from './cloud-recovery.mjs';
import {CloudProjects} from './cloud-projects.mjs';
import {CloudDemand} from './cloud-demand.mjs';

export const device=/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/;
const leaf=/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
export const chunk=384*1024, limit=16*1024*1024, ttl=30*60*1000;
// Pending cloud returns have no declared size yet: reserve their full budget.
export function returnQueueFull(sql,size) {
  const [usage]=sql.exec('SELECT COUNT(*) AS n, SUM(COALESCE(size,?)) AS bytes FROM orch_returns',limit).toArray();
  return usage.n>=8 || usage.bytes+size>128*1024*1024;
}
export function initReturns(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS orch_returns(
    task TEXT PRIMARY KEY, node TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL,
    size INTEGER, hash TEXT, next INTEGER DEFAULT 0, failure TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS orch_return_parts(
    task TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(task,idx),
    FOREIGN KEY(task) REFERENCES orch_returns(task) ON DELETE CASCADE)`);
}
const invalid=()=>error('云端操作无效。',400);
const denied=()=>error('设备授权无效。',403);
const conflict=()=>error('设备或任务状态已变更，请刷新。',409);
const fresh=(row,now)=>row && now-row.seen<45000 && row.seen<=now;

// Derive the path exclusively from a reviewed argv, never from a collect request.
export function outputPath({command,args:a}) {
  if(!Array.isArray(a) || !a.every(s=>typeof s==='string')) return;
  if(command!=='cargo') return ['rustc','cc','gcc','g++','clang','clang++'].includes(command) && a.length>=3 &&
    a.at(-2)==='-o' && a.indexOf('-o')===a.length-2 && leaf.test(a.at(-1)) ? a.at(-1) : undefined;
  if(a[0]!=='build' || a[1]!=='--frozen' || a[2]!=='--manifest-path' || !/^orch-src-[a-f0-9]{64}\/Cargo\.toml$/.test(a[3]) ||
      a[4]!=='--target-dir' || !/^orch-out-[a-f0-9]{32}$/.test(a[5]) || a[6]!=='--bin' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(a[7]??'')) return;
  const release=a[8]==='--release',rest=a.slice(release?9:8);
  if(rest.length && !(rest.length===2 && rest[0]==='--package' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(rest[1]))) return;
  return `${a[5]}/${release?'release':'debug'}/${a[7]}`;
}

// A machine can only report its own state and upload an owner-requested output.
// The only runnable operation is resuming the local pinned orch-node binary.
export class CloudControl {
  constructor(storage,env,workspace,approve) {
    this.storage=storage;
    this.adapter=id=>resumeAdapter(env,workspace,id);
    this.sql=storage.sql;
    this.recovery=new CloudRecovery(storage);
    this.projects=new CloudProjects(this.sql,env.SNAPSHOT_BUCKET,workspace);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_standby(
      id TEXT PRIMARY KEY, seen INTEGER NOT NULL, mode TEXT NOT NULL, intent TEXT, deadline INTEGER)`);
    initReturns(this.sql);
    this.demand=new CloudDemand(this,approve);
    this.expire();
  }
  one(query,...args) {return this.sql.exec(query,...args).toArray()[0];}
  expire() {
    this.projects.expire(Date.now());
    this.recovery.expire();
    this.sql.exec(`DELETE FROM orch_returns WHERE expires<=? OR NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=node)
      OR NOT EXISTS(SELECT 1 FROM tasks WHERE task_id=task AND state NOT IN ('failed','cancelled'))`,Date.now());
    this.sql.exec('DELETE FROM orch_standby WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)');
  }
  async scheduleExpiry() {
    const alarm=await this.storage.getAlarm();
    const due=this.one('SELECT MIN(expires) AS deadline FROM (SELECT expires FROM orch_returns UNION ALL SELECT expires FROM orch_recovery UNION ALL SELECT expires FROM orch_projects UNION ALL SELECT expires FROM orch_blocks UNION ALL SELECT MIN(due) FROM orch_demand)').deadline;
    if(due!==null && (alarm===null || alarm>due)) await this.storage.setAlarm(due);
  }
  async resume(id,adapter,now) {
    // Fence concurrent clicks before yielding. A callback never establishes live membership.
    const deadline=now+120000;
    this.sql.exec("INSERT OR REPLACE INTO orch_standby VALUES(?,?,'waking','wake',?)",id,now,deadline);
    let result;
    try { result=await adapter(crypto.randomUUID()); }
    catch {result='unknown';}
    if(result==='unknown') return error('未确认恢复结果，请先核对服务商状态。',502);
    if(result!=='waking') {
      this.sql.exec("UPDATE orch_standby SET mode=?,intent=NULL,deadline=NULL WHERE id=? AND mode='waking' AND deadline=?",result,id,deadline);
      return error(result==='reauth'?'请重新授权服务商。':'环境已回收，请使用「恢复设备」。',409);
    }
    return json({accepted:true});
  }
  draining(id,now) {
    return this.one(`SELECT 1 FROM tasks WHERE state NOT IN ('succeeded','failed','cancelled')
      AND (assigned_node_id=? OR json_extract(record_json,'$.req.pinned_node_id')=?) LIMIT 1`,id,id) ||
      this.one(`SELECT 1 FROM orch_projects WHERE id=? AND state='pending' AND expires>?`,id,now) ||
      this.one(`SELECT 1 FROM orch_returns r JOIN tasks t ON r.task=t.task_id WHERE r.node=? AND r.expires>?
        AND t.state NOT IN ('failed','cancelled') AND r.failure IS NULL AND (r.size IS NULL OR r.next*? < r.size) LIMIT 1`,id,now,chunk);
  }
  async handle(req,owner) {
    if(req.method!=='POST' || new URL(req.url).search) return invalid();
    const {value:v,status}=await readBoundedJson(req,AbortSignal.timeout(10000),owner?chunk:chunk*4/3+4096);
    if(status || !v || typeof v!=='object' || Array.isArray(v)) return invalid();
    const {action,node_id:id}=v;
    if(!owner) {
      if(!['poll','part','failure','restore','project_ack','project_read','resident_poll','scheduled_poll','resident_ack','resident_exit'].includes(action) || typeof v.token!=='string' || !/^orch_node_[a-f0-9]{48}$/.test(v.token)) return denied();
      const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v.token));
      const hex=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
      // Re-read after the await so a credential rotation fences the previous launcher.
      if(typeof id!=='string' || !device.test(id)) return denied();
      if(action==='restore') return this.recovery.handle(v,false,hex,Date.now());
      if(!this.one('SELECT 1 FROM nodes WHERE node_id=? AND token_sha256=?',id,hex)) return denied();
    }
    const now=Date.now();
    if(owner && action==='status') {
      this.expire();
      const outputs=this.sql.exec(`SELECT task,node,name,expires,size,hash,next,failure FROM orch_returns ORDER BY expires DESC`).toArray();
      const rows=this.sql.exec(`SELECT n.node_id AS id,s.mode,s.intent,s.seen,s.deadline,o.link,r.expires,l.session,p.cents,p.minutes,p.at_ms,y.session AS sync,x.session AS extended,z.session AS stream FROM nodes n
        LEFT JOIN orch_stream z ON z.id=n.node_id
        LEFT JOIN orch_extended x ON x.id=n.node_id
        LEFT JOIN orch_sync y ON y.id=n.node_id
        LEFT JOIN orch_launchers l ON l.id=n.node_id LEFT JOIN orch_prices p ON p.id=n.node_id
        LEFT JOIN orch_standby s ON s.id=n.node_id LEFT JOIN orch_origins o ON o.id=n.node_id
        LEFT JOIN orch_recovery r ON r.id=n.node_id WHERE n.node_id GLOB 'orch-cloud-*'`).toArray();
      return json(rows.map(r=>{
        const current=r.mode==='waking'?r.deadline>now:fresh(r,now);
        return {id:r.id,link:r.link,recovering:r.expires>now,mode:current||['reclaimed','reauth'].includes(r.mode)?r.mode:'offline',
          session:current&&r.mode==='active'?r.session:null,standbySession:current&&r.mode==='standby'?r.session:null,
          sync:r.sync && r.sync===r.session?2:1,cents:r.cents,minutes:r.minutes,priced:r.at_ms,
          extended:!!r.extended && r.extended===r.session,large:!!this.projects.bucket && !!r.extended && r.extended===r.session,
          stream:!!this.projects.bucket && !!r.stream && r.stream===r.session && r.extended===r.session,
          outputs:outputs.filter(o=>o.node===r.id).map(o=>({task:o.task,name:o.name.split('/').at(-1),expires:o.expires,size:o.size,
            hash:o.hash,state:o.failure?'failed':o.size && o.next*chunk>=o.size?'ready':'pending'})),
          intent:current&&r.deadline>now?r.intent:null,seen:r.seen,resumable:!!this.adapter(r.id),
          resident:this.demand.live(r.id,now)?.identity??null,scheduled:this.demand.scheduled(r.id,now)?.identity??null};
      }));
    }
    if(typeof id!=='string' || !device.test(id)) return invalid();
    const node=this.one('SELECT online FROM nodes WHERE node_id=?',id);
    if(!node) return conflict();
    if(!owner && ['resident_poll','scheduled_poll','resident_ack','resident_exit'].includes(action)) {
      const response=this.demand.resident(v,now);
      if(response.ok && (!action.endsWith('_poll') || this.demand.locked(id))) await this.scheduleExpiry();
      return response;
    }
    if(owner && action==='build_preflight') return this.demand.schedule(v,true);
    if(owner && action==='demand_status' && typeof v.task==='string') return this.demand.status(v.task,id);
    if(owner && action==='schedule') {
      const response=await this.demand.schedule(v);
      if(response.ok) await this.scheduleExpiry();
      return response;
    }
    if(owner && ['stage','wake','warm','sleep','recover'].includes(action) && this.demand.locked(id)) return conflict();
    if(owner && action==='price') return this.projects.policy(v);
    if((owner && action==='project_missing') || (!owner && action==='project_read')) return this.projects.blocks(v,owner,now);
    if(owner && ['stage','project_put'].includes(action)) {
      const result=await (action==='stage'?this.projects.stage(v):this.projects.put(v));
      if(result.ok) await this.scheduleExpiry();
      return result;
    }
    if((owner && action==='project_status') || (!owner && action==='project_ack')) return this.projects.receipt(v,owner,now);
    if(owner && ['recover','continue_recovery','cancel_recovery','confirm_recovery','bind_session'].includes(action)) {
      const response=this.recovery.handle(v,true,null,now);
      if(action==='recover' && response.ok) await this.scheduleExpiry();
      return response;
    }
    const row=this.one('SELECT * FROM orch_standby WHERE id=?',id);
    if(owner && row?.mode==='waking' && row.deadline>now && action!=='read' && action!=='collect') return conflict();
    const busy=()=>this.one(`SELECT 1 FROM tasks WHERE assigned_node_id=? AND state IN ('running','dispatched') LIMIT 1`,id);
    // Recheck on delivery: another submission or return may race the sleep request.
    const draining=()=>this.draining(id,now);
    if(owner && ['reclaimed','reauth','offline'].includes(action)) {
      // Out-of-band confirmations only. Never infer eviction from a missed heartbeat.
      if(node.online || (fresh(row,now) && ['active','standby'].includes(row.mode))) return conflict();
      this.sql.exec('INSERT OR REPLACE INTO orch_standby VALUES(?,0,?,NULL,NULL)',id,action);
      return json({ok:true});
    }
    if(owner && ['sleep','wake','warm'].includes(action)) {
      if(this.recovery.pending(id,now)) return conflict();
      if(v.session!==undefined && (action==='wake' || typeof v.session!=='string' || !this.one(`SELECT 1 FROM orch_launchers l
        JOIN orch_sync y ON y.id=l.id AND y.session=l.session JOIN nodes n ON n.node_id=l.id
        WHERE l.id=? AND l.session=? AND EXISTS(SELECT 1 FROM json_each(n.profile_json,'$.workspaces') WHERE json_extract(value,'$.project_id')='build')
        AND NOT EXISTS(SELECT 1 FROM json_each(n.profile_json,'$.tags') WHERE value LIKE 'loom-eval-v1:%')`,id,v.session))) return conflict();
      if(action==='wake' && !node.online && !fresh(row,now) && row?.mode!=='reclaimed' && !busy()) {
        const adapter=this.adapter(id);
        if(adapter) return this.resume(id,adapter,now);
      }
      if(!fresh(row,now) || row.mode!==(action==='sleep'?'active':'standby') ||
          !!node.online!==(action==='sleep') || busy() || (row.intent && row.deadline>now)) return conflict();
      if(action==='sleep' && draining()) return conflict();
      this.sql.exec('UPDATE orch_standby SET intent=?,deadline=? WHERE id=?',action==='warm'?'wake':action,now+45000,id);
      return json({accepted:true});
    }
    if(!owner && action==='poll') {
      if(!['active','standby'].includes(v.mode)) return invalid();
      if(this.recovery.pending(id,now)) this.recovery.cancel(id);
      const pending=fresh(row,now) && row.deadline>now && row.mode===v.mode &&
        (this.one('SELECT session FROM orch_launchers WHERE id=?',id)?.session??null)===(v.session??null) &&
        (row.intent==='wake' || (row.intent==='sleep' && !draining()));
      const intent=pending?row.intent:null;
      this.sql.exec('INSERT OR REPLACE INTO orch_standby VALUES(?,?,?,?,?)',id,now,v.mode,intent,pending?row.deadline:null);
      const output=this.one(`SELECT r.task,r.name,r.next,r.hash,t.created_at_ms,t.updated_at_ms FROM orch_returns r JOIN tasks t ON t.task_id=r.task
        WHERE r.node=? AND t.assigned_node_id=r.node AND t.state='succeeded' AND r.expires>?
        AND r.failure IS NULL AND (r.size IS NULL OR r.next*? < r.size) ORDER BY r.expires LIMIT 1`,id,now,chunk);
      const project=this.projects.poll(v,now);
      const release=intent==='sleep' && this.one("SELECT 1 FROM orch_demand WHERE id=? AND state='draining'",id);
      return json({intent,output:output||null,...(project?{project}:{}),...(release?{release:true}:{})});
    }
    const result=this.artifact(v,owner,now);
    if(owner && action==='collect' && result.ok) await this.scheduleExpiry();
    return result;
  }
  artifact(v,owner,now) {
    const {action,node_id:id,task,idx}=v;
    if(typeof task!=='string' || task.length>128 || !task) return invalid();
    const t=this.one('SELECT state,assigned_node_id,record_json,created_at_ms FROM tasks WHERE task_id=?',task);
    if(!t) return conflict();
    const row=this.one('SELECT * FROM orch_returns WHERE task=? AND node=? AND expires>?',task,id,now);
    if(owner && action==='collect' && !row) {
      if(this.one('SELECT 1 FROM orch_origins WHERE id=? AND rotated>=?',id,t.created_at_ms)) return conflict();
      const {req:r}=JSON.parse(t.record_json),p=r.payload,name=outputPath(p);
      if(r.pinned_node_id!==id || !r.requires_approval || r.project_id!=='build' || p.kind!=='build_test' ||
          !name || (p.command==='cargo' && !this.projects.extended(id)) ||
          !['awaiting_approval','queued','dispatched','running','succeeded'].includes(t.state)) return invalid();
      this.expire();
      if(returnQueueFull(this.sql,limit)) return error('回传队列已满。',429);
      this.sql.exec('INSERT INTO orch_returns(task,node,name,expires) VALUES(?,?,?,?)',task,id,name,now+ttl);
      return json({pending:true});
    }
    if(!row) return error('产物回传已过期。',410);
    if(['failed','cancelled'].includes(t.state)) return error('任务未成功，已停止回传。',409);
    if(row.failure) return error('产物不可读、已变更或超过 16 MiB。',422);
    if(t.state!=='succeeded' || t.assigned_node_id!==id) return owner?json({pending:true}):conflict();
    const done=row.size!==null && row.next*chunk>=row.size;
    if(owner && ['collect','read'].includes(action)) {
      if(!done) return json({pending:true});
      if(idx===undefined) return json({name:row.name.split('/').at(-1),size:row.size,hash:row.hash,parts:row.next});
      if(!Number.isSafeInteger(idx) || idx<0 || idx>=row.next) return invalid();
      return json(this.one('SELECT data FROM orch_return_parts WHERE task=? AND idx=?',task,idx));
    }
    if(owner || done) return conflict();
    if(action==='failure') {
      this.sql.exec("UPDATE orch_returns SET failure='unavailable' WHERE task=?",task);
      return json({ok:true});
    }
    const {size,hash,data}=v;
    if(action!=='part' || idx!==row.next || !Number.isSafeInteger(size) || size<1 || size>limit ||
        typeof hash!=='string' || !/^[a-f0-9]{64}$/.test(hash) || (row.size!==null && (row.size!==size || row.hash!==hash)) ||
        !decodeBase64(data,Math.min(chunk,size-idx*chunk))) return invalid();
    this.sql.exec('INSERT INTO orch_return_parts VALUES(?,?,?)',task,idx,data);
    this.sql.exec('UPDATE orch_returns SET size=?,hash=?,next=next+1 WHERE task=?',size,hash,task);
    this.sql.exec("UPDATE orch_standby SET seen=? WHERE id=? AND mode IN ('active','standby')",now,id);
    return json({ok:true});
  }
}
