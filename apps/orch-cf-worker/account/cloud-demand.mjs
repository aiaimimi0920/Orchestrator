import {error,json} from './identity.mjs';
import {cloudIdentity} from './cloud-providers.mjs';
import {validFiles} from './cloud-projects.mjs';

const conflict=()=>error('原机、审批或驻留授权已变化。',409);
const bad=()=>error('云调度请求无效。',400);
const hash=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const sha=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',typeof s==='string'?new TextEncoder().encode(s):s)),
  b=>b.toString(16).padStart(2,'0')).join('');
const taskId=s=>typeof s==='string' && /^task_s[a-f0-9]{32}$/.test(s);
const current=(r,now)=>r && r.seen<=now && r.seen>now-45000;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// Approval is for a single immutable task already tracked by the caller's
// compute grant. No bearer, shell, callback URL or vendor login is stored.
function reviewed(t,id,digest) {
  if(!t || t.state!=='awaiting_approval') return false;
  const {req:r,workflow_id}=JSON.parse(t.record_json),p=r.payload;
  return !workflow_id && r.target_kind==='direct_node' && r.project_id==='build' &&
    r.pinned_node_id===id && r.affinity==='pin_local_only' && r.requires_approval===true &&
    r.retry_on_disconnect===false && r.max_retries===0 && r.timeout_secs===600 &&
    same(r.depends_on,[]) && same(r.resource_leases,[]) && r.required_os==='linux' &&
    same(r.required_tags,['rustc','arch:x86_64','cpu','orch:capacity:100:0:1:1']) &&
    p?.kind==='build_test' && p.command==='rustc' && same(p.env,{}) &&
    /^build-[a-f0-9]{32}$/.test(p.args?.[4]) &&
    same(p.args,[`orch-src-${digest}/main.rs`,`-Cincremental=orch-inc-${digest}`,'-O','-o',p.args[4]]);
}

export class CloudDemand {
  constructor(control,approve) {
    this.control=control;
    this.sql=control.sql;
    this.approve=approve;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_residents(
      id TEXT PRIMARY KEY REFERENCES nodes(node_id) ON DELETE CASCADE,
      identity TEXT NOT NULL,credential TEXT NOT NULL,seen INTEGER NOT NULL,lease INTEGER NOT NULL,last_claim INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_demand(
      task TEXT PRIMARY KEY,id TEXT NOT NULL,identity TEXT NOT NULL,credential TEXT NOT NULL,
      baseline INTEGER NOT NULL,cents INTEGER,digest TEXT NOT NULL,files TEXT,deadline INTEGER NOT NULL,
      state TEXT NOT NULL,due INTEGER NOT NULL,nonce TEXT,until_ms INTEGER,launcher TEXT,
      first_ms INTEGER,second_ms INTEGER,reason TEXT,finished INTEGER)`);
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS orch_demand_lock ON orch_demand(id) WHERE finished IS NULL');
    this.sql.exec('CREATE INDEX IF NOT EXISTS orch_demand_due ON orch_demand(due)');
    // A vendor-scheduled foreground invocation is not a continuous resident.
    // Keep its explicit, finite opt-in separate from the live poll window.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_scheduled_agents(
      id TEXT PRIMARY KEY REFERENCES nodes(node_id) ON DELETE CASCADE,
      identity TEXT NOT NULL,credential TEXT NOT NULL,expires INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_scheduled_jobs(
      task TEXT PRIMARY KEY REFERENCES orch_demand(task) ON DELETE CASCADE,deadline INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_build_slots(
      id TEXT PRIMARY KEY REFERENCES nodes(node_id) ON DELETE CASCADE,nonce TEXT NOT NULL,expires INTEGER NOT NULL)`);
  }
  one(q,...args) {return this.control.one(q,...args);}
  scheduled(id,now) {
    return this.one(`SELECT a.identity,a.expires,r.last_claim FROM orch_scheduled_agents a
      JOIN nodes n ON n.node_id=a.id AND n.token_sha256=a.credential
      JOIN orch_residents r ON r.id=a.id AND r.identity=a.identity AND r.credential=a.credential
      WHERE a.id=? AND a.expires>=? AND r.lease<=?`,id,now+270000,now);
  }
  live(id,now) {
    return this.one(`SELECT r.identity,r.lease,r.last_claim FROM orch_residents r JOIN nodes n ON n.node_id=r.id
      WHERE r.id=? AND n.token_sha256=r.credential AND r.seen BETWEEN ? AND ? AND r.lease>=?`,id,now-44999,now,now+270000);
  }
  locked(id) {return !!this.one('SELECT 1 FROM orch_demand WHERE id=? AND finished IS NULL',id);}
  node(id) {
    return this.one(`SELECT n.online,n.token_sha256 AS credential,n.profile_json,p.cents,p.minutes,s.mode,s.seen,s.intent,s.deadline,l.session,
      json_extract(n.profile_json,'$.last_heartbeat_ms') AS beat FROM nodes n LEFT JOIN orch_prices p ON p.id=n.node_id
      LEFT JOIN orch_standby s ON s.id=n.node_id LEFT JOIN orch_launchers l ON l.id=n.node_id WHERE n.node_id=?`,id);
  }
  eligible(n,j,now) {
    if(!n || n.credential!==j.credential || n.cents!==j.cents || (n.minutes!=null && n.minutes<10) ||
       this.control.recovery.pending(j.id,now) || ['reauth','reclaimed'].includes(n.mode) || (n.intent && n.deadline>now)) return false;
    const profile=JSON.parse(n.profile_json);
    return profile.os==='linux' && profile.workspaces.some(w=>w.project_id==='build') &&
      ['rustc','arch:x86_64','cpu'].every(tag=>profile.tags.includes(tag)) && !profile.tags.some(s=>s.startsWith('loom-eval-v1:'));
  }
  waiting(j,now,scheduled=false) {
    const n=this.node(j.id),r=scheduled?this.scheduled(j.id,now):this.live(j.id,now);
    return r && r.identity===j.identity && r.last_claim!==j.baseline && this.eligible(n,j,now) &&
      (!scheduled || (r.expires>=j.deadline+30000 && now<j.deadline-240000)) &&
      !n.online && !current(n,now) && n.beat===j.baseline && now<j.deadline &&
      (!j.task ? !this.control.draining(j.id,now) :
      reviewed(this.one('SELECT state,record_json FROM tasks WHERE task_id=?',j.task),j.id,j.digest) &&
      !this.one(`SELECT 1 FROM tasks WHERE task_id<>? AND state NOT IN ('succeeded','failed','cancelled') AND
        (assigned_node_id=? OR json_extract(record_json,'$.req.pinned_node_id')=?) LIMIT 1`,j.task,j.id,j.id));
  }
  status(task,id) {
    const row=this.one(`SELECT task,id AS node_id,state,baseline,digest,deadline,first_ms,second_ms,reason,finished
      FROM orch_demand WHERE task=? AND id=?`,task,id);
    return row?json(row):conflict();
  }
  async schedule(v,preflight=false) {
    const {node_id:id,task,baseline,cents,files,digest,identity,deadline}=v;
    const scheduled=v.route==='scheduled';
    if(!cloudIdentity(id) || (preflight?task!==undefined:!taskId(task)) || !hash(identity) || !hash(digest) || v.approved!==true ||
        !(scheduled || v.route===undefined || v.route==='resident') ||
        !Number.isSafeInteger(baseline) || baseline<=0 || !Number.isSafeInteger(deadline) ||
        !(cents===null || (Number.isSafeInteger(cents) && cents>=0)) || !validFiles(files,false) ||
        !files.some(([name])=>name==='main.rs') || await sha(JSON.stringify(files))!==digest) return bad();
    const now=Date.now(),n=this.node(id);
    const previous=!preflight && this.one(`SELECT d.*,s.deadline AS requested FROM orch_demand d
      LEFT JOIN orch_scheduled_jobs s USING(task) WHERE d.task=?`,task);
    if(previous) return scheduled===(previous.requested!=null) && deadline===(previous.requested??previous.deadline) &&
      Object.entries({id,digest,baseline,cents,identity}).every(([k,x])=>previous[k]===x)?this.status(task,id):conflict();
    if(!n || baseline>now || deadline<=now || deadline>now+(scheduled?1140000:240000) || this.locked(id) ||
        !this.waiting({id,task,baseline,cents,deadline,digest,identity,credential:n.credential},now,scheduled)) return conflict();
    // Serialize competing business requests across task creation and grant
    // tracking. An interrupted handoff blocks this node for at most 30 s.
    const slot=this.one('SELECT nonce FROM orch_build_slots WHERE id=? AND expires>?',id,now);
    // Keep the credential fence internal; a pre-upgrade bare nonce cannot match.
    const bound=nonce=>`${nonce}:${n.credential}`;
    if(preflight) {
      if(slot) return conflict();
      const reservation=crypto.randomUUID();
      this.sql.exec('INSERT OR REPLACE INTO orch_build_slots(id,nonce,expires) VALUES(?,?,?)',id,bound(reservation),now+30000);
      return json({reservation});
    }
    if(slot ? typeof v.reservation!=='string' || slot.nonce!==bound(v.reservation) : v.reservation!==undefined) return conflict();
    const receipt=this.control.artifact({action:'collect',node_id:id,task},true,now);
    if(!receipt.ok) return receipt;
    this.sql.exec(`INSERT INTO orch_demand(task,id,identity,credential,baseline,cents,digest,files,deadline,state,due)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,task,id,identity,n.credential,baseline,cents,digest,JSON.stringify(files),deadline,
      scheduled?'rendezvous':'waiting',scheduled?deadline-240000:Math.min(deadline,now+45000));
    if(scheduled) this.sql.exec('INSERT INTO orch_scheduled_jobs VALUES(?,?)',task,deadline);
    if(slot) this.sql.exec('DELETE FROM orch_build_slots WHERE id=?',id);
    return this.status(task,id);
  }
  // Only an authenticated original device can opt in. Issuing the frame
  // consumes its heartbeat before any response or external side effect.
  resident(v,now) {
    const {node_id:id,identity,lease,receipt}=v;
    if(!cloudIdentity(id) || !hash(identity) || !Number.isSafeInteger(lease) || lease<=now || lease>now+30*86400000) return bad();
    const {credential}=this.node(id);
    const j=this.one('SELECT * FROM orch_demand WHERE id=? AND finished IS NULL',id);
    if(v.action==='resident_ack') {
      if(!j || j.state!=='issued' || j.identity!==identity || j.credential!==credential || j.until_ms<=now ||
         receipt?.ok!==true || !hash(receipt.launcherHash) || receipt.action!=='resume' || receipt.identity!==identity ||
         receipt.nonce!==j.nonce || receipt.heartbeat!==j.baseline || receipt.expires!==j.until_ms) return conflict();
      this.sql.exec(`UPDATE orch_demand SET state='connecting',launcher=?,due=? WHERE task=?`,receipt.launcherHash,now+1000,j.task);
      return json({accepted:true});
    }
    if(v.action==='resident_exit') {
      if(!j || j.state!=='draining' || j.identity!==identity || j.credential!==credential || j.nonce!==v.nonce ||
         now>=j.deadline || now>=j.until_ms+45000) return conflict();
      this.sql.exec("UPDATE orch_demand SET state='exited',due=? WHERE task=?",now+1000,j.task);
      return json({accepted:true});
    }
    const scheduled=v.action==='scheduled_poll';
    if(scheduled && (this.live(id,now) || lease<now+270000)) return conflict();
    if(j && (j.identity!==identity || j.credential!==credential ||
        (scheduled && j.state!=='rendezvous') || (!scheduled && j.state==='rendezvous'))) return json({frame:null});
    if(scheduled) this.sql.exec('INSERT OR REPLACE INTO orch_scheduled_agents VALUES(?,?,?,?)',id,identity,credential,lease);
    else this.sql.exec('DELETE FROM orch_scheduled_agents WHERE id=?',id);
    this.sql.exec(`INSERT INTO orch_residents(id,identity,credential,seen,lease) VALUES(?,?,?,?,?) ON CONFLICT(id)
      DO UPDATE SET identity=excluded.identity,credential=excluded.credential,seen=excluded.seen,lease=excluded.lease`,id,identity,credential,now,scheduled?now:lease);
    if(!j || j.state!==(scheduled?'rendezvous':'waiting') || !this.waiting(j,now,scheduled)) return json({frame:null});
    const nonce=crypto.randomUUID(),expires=Math.min(j.deadline,now+60000);
    this.sql.exec('UPDATE orch_residents SET last_claim=? WHERE id=?',j.baseline,id);
    this.sql.exec(`UPDATE orch_demand SET state='issued',nonce=?,until_ms=?,due=?,deadline=? WHERE task=?`,
      nonce,expires,expires,Math.min(j.deadline,now+240000),j.task);
    return json({frame:{action:'resume',identity,nonce,expires,heartbeat:j.baseline}});
  }
  async finish(j,reason=null) {
    const now=Date.now();
    this.sql.exec(`UPDATE orch_demand SET state=?,reason=?,files=NULL,finished=?,due=? WHERE task=?`,
      reason?'blocked':'succeeded',reason,now,now+1800000,j.task);
    // A failed handoff must not silently occupy the output queue forever.
    if(reason && this.one("SELECT 1 FROM tasks WHERE task_id=? AND state IN ('awaiting_approval','queued')",j.task)) {
      const response=await this.approve(j.task,false);
      if(!response.ok) this.sql.exec("UPDATE orch_demand SET reason=reason||':cancel_unconfirmed' WHERE task=?",j.task);
      this.control.expire();
    }
  }
  async tick() {
    const now=Date.now();
    this.sql.exec('DELETE FROM orch_demand WHERE due<=? AND finished IS NOT NULL',now);
    const due=this.sql.exec('SELECT task FROM orch_demand WHERE due<=? AND finished IS NULL ORDER BY due LIMIT 8',now).toArray();
    for(const {task} of due) {
      const j=this.one('SELECT * FROM orch_demand WHERE task=? AND due<=? AND finished IS NULL',task,now);
      if(!j) continue;
      this.sql.exec('UPDATE orch_demand SET due=? WHERE task=?',Math.min(j.deadline,Date.now()+3000),task);
      await this.advance(j);
    }
  }
  async verified(task,id,meta) {
    // Read one bounded part at a time; a node-supplied digest by itself
    // isn't evidence that the retained bytes match what was advertised.
    if(!hash(meta.hash) || !Number.isSafeInteger(meta.size) || meta.size<1 || meta.size>16*1024*1024 ||
        meta.parts!==Math.ceil(meta.size/393216)) return false;
    const starts=this.sql.exec(`SELECT message FROM task_events WHERE task_id=? AND stream='system'
      AND message LIKE 'Started on node %' LIMIT 2`,task).toArray();
    if(starts.length!==1 || starts[0].message!==`Started on node '${id}'`) return false;
    const bytes=new Uint8Array(meta.size);
    for(let i=0;i<meta.parts;i++) {
      const part=this.one('SELECT data FROM orch_return_parts WHERE task=? AND idx=?',task,i);
      if(!part) return false;
      const raw=atob(part.data),offset=i*393216;
      if(raw.length!==Math.min(meta.size-offset,393216)) return false;
      for(let k=0;k<raw.length;k++) bytes[offset+k]=raw.charCodeAt(k);
    }
    return await sha(bytes)===meta.hash;
  }
  async advance(j) {
    const {id,task,baseline,digest,state}=j;
    if(Date.now()>=j.deadline) return this.finish(j,'deadline');
    if(state==='rendezvous') return this.finish(j,'scheduled_poll_timeout');
    if(state==='waiting') {
      if(!this.waiting(j,Date.now())) return this.finish(j,'baseline_changed');
      return;
    }
    if(state==='issued') {
      if(Date.now()>=j.until_ms) return this.finish(j,'delivery_unconfirmed');
      return;
    }
    const session=this.node(id)?.session,match=session && await sha(session)===j.launcher;
    const now=Date.now(),n=this.node(id);
    if(!n || n.credential!==j.credential || now>=j.deadline) return this.finish(j,'device_changed');
    if(state==='draining' || state==='exited') {
      if(!match || session!==n.session) return this.finish(j,'launcher_changed');
      if(!n.online && state==='exited') {
        this.sql.exec("UPDATE orch_standby SET mode='offline',seen=0,intent=NULL,deadline=NULL WHERE id=?",id);
        return this.finish(j);
      }
      if(now>=j.until_ms+45000) return this.finish(j,'exit_unconfirmed');
      return;
    }
    if(!this.eligible(n,j,now)) return this.finish(j,'policy_changed');
    const t=this.one('SELECT state,record_json,assigned_node_id FROM tasks WHERE task_id=?',task);
    if(!t || ['failed','cancelled'].includes(t.state)) return this.finish(j,'task_stopped');
    if(state==='connecting' && (!current(n,now) || !n.online)) return;
    if(!match || n.session!==session || !this.control.projects.active(id,session,now,true) ||
        n.beat<=baseline || n.beat>now || now-n.beat>45000 || n.beat<j.first_ms) return this.finish(j,'launcher_changed');
    if(state==='connecting' || state==='staging') {
      if(!reviewed(t,id,digest)) return this.finish(j,'approval_changed');
      if(!j.first_ms) {
        this.sql.exec('UPDATE orch_demand SET first_ms=? WHERE task=?',n.beat,task);
        return;
      }
      if(n.beat===j.first_ms) return;
      const m=JSON.parse(n.profile_json).metrics;
      if(!m || !(m.max_concurrency>m.active_tasks && m.free_disk_gib>=1 && m.cpu_usage_pct<=100)) return;
      if(state==='connecting') {
        const result=await this.control.projects.stage({node_id:id,session,digest,files:JSON.parse(j.files)},()=>{
          const at=Date.now();
          return at<j.deadline && this.eligible(this.node(id),j,at) &&
            this.one("SELECT 1 FROM tasks WHERE task_id=? AND state='awaiting_approval'",task);
        });
        if(!result.ok) return this.finish(j,'stage_rejected');
        this.sql.exec(`UPDATE orch_demand SET state='staging',files=NULL,second_ms=? WHERE task=?`,n.beat,task);
        return;
      }
      const src=this.one('SELECT state FROM orch_projects WHERE id=? AND digest=? AND session=? AND expires>?',id,digest,session,now);
      if(src?.state==='pending') return;
      if(!['ready','cached'].includes(src?.state) || !this.one('SELECT 1 FROM orch_returns WHERE task=? AND node=? AND expires>? AND failure IS NULL',task,id,now))
        return this.finish(j,'receipt_missing');
      // Persist the point of no return. On alarm retries reconcile the native
      // task instead of re-issuing even an apparently lost approval.
      this.sql.exec(`UPDATE orch_demand SET state='submitted' WHERE task=?`,task);
      const response=await this.approve(task,true);
      if(!response.ok) return this.finish(j,'approval_unconfirmed');
      return;
    }
    if(state!=='submitted' || t.state==='awaiting_approval') return this.finish(j,'approval_unconfirmed');
    if(t.state==='queued') return this.finish(j,'not_dispatched');
    if(t.state!=='succeeded') return;
    const output=this.control.artifact({action:'read',node_id:id,task},true,now);
    if(!output.ok || t.assigned_node_id!==id || JSON.parse(t.record_json).exit_code!==0) return this.finish(j,'return_failed');
    const meta=await output.json();
    if(!meta.hash || this.control.draining(id,Date.now())) return;
    if(!await this.verified(task,id,meta)) return this.finish(j,'verification_failed');
    const at=Date.now(),fresh=this.node(id);
    if(at>=j.deadline || fresh?.session!==session || !this.eligible(fresh,j,at) ||
       !this.control.projects.active(id,session,at,true)) return this.finish(j,'launcher_changed');
    if(this.control.draining(id,at)) return;
    this.sql.exec("UPDATE orch_standby SET intent='sleep',deadline=? WHERE id=?",at+45000,id);
    this.sql.exec("UPDATE orch_demand SET state='draining',until_ms=? WHERE task=?",at,task);
  }
}
