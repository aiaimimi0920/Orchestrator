import {error,json,decodeBase64} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {resumeAdapter} from './cloud-providers.mjs';
import {CloudRecovery} from './cloud-recovery.mjs';

const device=/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/;
const leaf=/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
const chunk=384*1024, limit=16*1024*1024, ttl=30*60*1000;
const invalid=()=>error('云端操作无效。',400);
const denied=()=>error('设备授权无效。',403);
const conflict=()=>error('设备或任务状态已变更，请刷新。',409);
const fresh=(row,now)=>row && now-row.seen<45000 && row.seen<=now;

// A machine can only report its own state and upload an owner-requested output.
// The only runnable operation is resuming the local pinned orch-node binary.
export class CloudControl {
  constructor(storage,env,workspace) {
    this.storage=storage;
    this.adapter=id=>resumeAdapter(env,workspace,id);
    this.sql=storage.sql;
    this.recovery=new CloudRecovery(storage);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_standby(
      id TEXT PRIMARY KEY, seen INTEGER NOT NULL, mode TEXT NOT NULL, intent TEXT, deadline INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_returns(
      task TEXT PRIMARY KEY, node TEXT NOT NULL, name TEXT NOT NULL, expires INTEGER NOT NULL,
      size INTEGER, hash TEXT, next INTEGER DEFAULT 0, failure TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_return_parts(
      task TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(task,idx),
      FOREIGN KEY(task) REFERENCES orch_returns(task) ON DELETE CASCADE)`);
    this.expire();
  }
  one(query,...args) {return this.sql.exec(query,...args).toArray()[0];}
  expire() {
    this.recovery.expire();
    this.sql.exec(`DELETE FROM orch_returns WHERE expires<=? OR NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=node)
      OR NOT EXISTS(SELECT 1 FROM tasks WHERE task_id=task AND state NOT IN ('failed','cancelled'))`,Date.now());
    this.sql.exec('DELETE FROM orch_standby WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)');
  }
  async scheduleExpiry() {
    const alarm=await this.storage.getAlarm();
    const due=this.one('SELECT MIN(expires) AS deadline FROM (SELECT expires FROM orch_returns UNION ALL SELECT expires FROM orch_recovery)').deadline;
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
  async handle(req,owner) {
    if(req.method!=='POST' || new URL(req.url).search) return invalid();
    const {value:v,status}=await readBoundedJson(req,AbortSignal.timeout(10000),owner?2048:chunk*4/3+4096);
    if(status || !v || typeof v!=='object' || Array.isArray(v)) return invalid();
    const {action,node_id:id}=v;
    if(!owner) {
      if(!['poll','part','failure','restore'].includes(action) || typeof v.token!=='string' || !/^orch_node_[a-f0-9]{48}$/.test(v.token)) return denied();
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
      const rows=this.sql.exec(`SELECT n.node_id AS id,s.mode,s.intent,s.seen,s.deadline,o.link,r.expires FROM nodes n
        LEFT JOIN orch_standby s ON s.id=n.node_id LEFT JOIN orch_origins o ON o.id=n.node_id
        LEFT JOIN orch_recovery r ON r.id=n.node_id WHERE n.node_id GLOB 'orch-cloud-*'`).toArray();
      return json(rows.map(r=>{
        const current=r.mode==='waking'?r.deadline>now:fresh(r,now);
        return {id:r.id,link:r.link,recovering:r.expires>now,mode:current||['reclaimed','reauth'].includes(r.mode)?r.mode:'offline',
          intent:current&&r.deadline>now?r.intent:null,seen:r.seen,resumable:!!this.adapter(r.id)};
      }));
    }
    if(typeof id!=='string' || !device.test(id)) return invalid();
    const node=this.one('SELECT online FROM nodes WHERE node_id=?',id);
    if(!node) return conflict();
    if(owner && ['recover','continue_recovery','cancel_recovery','confirm_recovery','bind_session'].includes(action)) {
      const response=this.recovery.handle(v,true,null,now);
      if(action==='recover' && response.ok) await this.scheduleExpiry();
      return response;
    }
    const row=this.one('SELECT * FROM orch_standby WHERE id=?',id);
    if(owner && row?.mode==='waking' && row.deadline>now && action!=='read' && action!=='collect') return conflict();
    const busy=()=>this.one(`SELECT 1 FROM tasks WHERE assigned_node_id=? AND state IN ('running','dispatched') LIMIT 1`,id);
    if(owner && ['reclaimed','reauth','offline'].includes(action)) {
      // Out-of-band confirmations only. Never infer eviction from a missed heartbeat.
      if(node.online || (fresh(row,now) && ['active','standby'].includes(row.mode))) return conflict();
      this.sql.exec('INSERT OR REPLACE INTO orch_standby VALUES(?,0,?,NULL,NULL)',id,action);
      return json({ok:true});
    }
    if(owner && ['sleep','wake'].includes(action)) {
      if(this.recovery.pending(id,now)) return conflict();
      if(action==='wake' && !node.online && !fresh(row,now) && row?.mode!=='reclaimed' && !busy()) {
        const adapter=this.adapter(id);
        if(adapter) return this.resume(id,adapter,now);
      }
      if(!fresh(row,now) || row.mode!==(action==='sleep'?'active':'standby') ||
          !!node.online!==(action==='sleep') || busy() || (row.intent && row.deadline>now)) return conflict();
      this.sql.exec('UPDATE orch_standby SET intent=?,deadline=? WHERE id=?',action,now+45000,id);
      return json({accepted:true});
    }
    if(!owner && action==='poll') {
      if(!['active','standby'].includes(v.mode)) return invalid();
      if(this.recovery.pending(id,now)) this.recovery.cancel(id);
      const pending=fresh(row,now) && row.deadline>now && row.mode===v.mode &&
        (row.intent==='wake' || (row.intent==='sleep' && !busy()));
      const intent=pending?row.intent:null;
      this.sql.exec('INSERT OR REPLACE INTO orch_standby VALUES(?,?,?,?,?)',id,now,v.mode,intent,pending?row.deadline:null);
      const output=this.one(`SELECT r.task,r.name,r.next,r.hash,t.created_at_ms,t.updated_at_ms FROM orch_returns r JOIN tasks t ON t.task_id=r.task
        WHERE r.node=? AND t.assigned_node_id=r.node AND t.state='succeeded' AND r.expires>?
        AND r.failure IS NULL AND (r.size IS NULL OR r.next*? < r.size) ORDER BY r.expires LIMIT 1`,id,now,chunk);
      return json({intent,output:output||null});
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
      const {req:r}=JSON.parse(t.record_json),p=r.payload,a=p.args;
      if(r.pinned_node_id!==id || !r.requires_approval || r.project_id!=='build' || p.kind!=='build_test' ||
          !['rustc','cc','gcc','g++','clang','clang++'].includes(p.command) || !Array.isArray(a) || a.length<3 ||
          a.at(-2)!=='-o' || a.indexOf('-o')!==a.length-2 || !leaf.test(a.at(-1)) ||
          !['awaiting_approval','queued','dispatched','running','succeeded'].includes(t.state)) return invalid();
      this.expire();
      if(this.one('SELECT count(*) AS n FROM orch_returns').n>=8) return error('回传队列已满。',429);
      this.sql.exec('INSERT INTO orch_returns(task,node,name,expires) VALUES(?,?,?,?)',task,id,a.at(-1),now+ttl);
      return json({pending:true});
    }
    if(!row) return error('产物回传已过期。',410);
    if(['failed','cancelled'].includes(t.state)) return error('任务未成功，已停止回传。',409);
    if(row.failure) return error('产物不可读、已变更或超过 16 MiB。',422);
    if(t.state!=='succeeded' || t.assigned_node_id!==id) return owner?json({pending:true}):conflict();
    const done=row.size!==null && row.next*chunk>=row.size;
    if(owner && ['collect','read'].includes(action)) {
      if(!done) return json({pending:true});
      if(idx===undefined) return json({name:row.name,size:row.size,hash:row.hash,parts:row.next});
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
    return json({ok:true});
  }
}
