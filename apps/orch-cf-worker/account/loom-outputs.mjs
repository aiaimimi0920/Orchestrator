import {error,json,decodeBase64,sha256Hex} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {chunk,limit,ttl,initReturns,outputPath,returnQueueFull} from './cloud-control.mjs';

const denied=()=>error('设备或任务授权无效。',403);
const invalid=()=>error('产物回传参数无效。',400);
const ready=`FROM orch_returns r JOIN tasks t ON t.task_id=r.task AND t.assigned_node_id=r.node
  WHERE r.node GLOB 'orch-loom-*' AND t.state='succeeded' AND r.expires>? AND r.next*${chunk}>=r.size`;

// No cloud launcher or background file access. Only a live, assigned executor
// can push the reviewed output, and the owner cannot read a partial/failed build.
export class LoomOutputs {
  constructor(storage) {
    this.storage=storage;
    this.sql=storage.sql;
    initReturns(this.sql);
    this.expire();
  }
  one(query,...args) {return this.sql.exec(query,...args).toArray()[0];}
  expire() {
    this.sql.exec(`DELETE FROM orch_returns WHERE node GLOB 'orch-loom-*' AND (expires<=?
      OR NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=node)
      OR NOT EXISTS(SELECT 1 FROM tasks WHERE task_id=task AND assigned_node_id=node
        AND state IN ('dispatched','running','succeeded')))`,Date.now());
  }
  async scheduleExpiry() {
    const alarm=await this.storage.getAlarm();
    const due=this.one("SELECT MIN(expires) AS due FROM orch_returns WHERE node GLOB 'orch-loom-*'").due;
    if(due!==null && (alarm===null || due<alarm)) await this.storage.setAlarm(due);
  }
  async handle(req,owner) {
    if(req.method!=='POST' || new URL(req.url).search) return invalid();
    const {value:v,status}=await readBoundedJson(req,AbortSignal.timeout(10000),owner?4096:chunk*4/3+4096);
    if(status || !v || typeof v!=='object' || Array.isArray(v)) return invalid();
    const {action,node_id:id,task,idx}=v;
    if(owner && action==='status') {
      const rows=this.sql.exec(`SELECT r.task,r.node,r.name,r.expires,r.size,r.hash ${ready}`,Date.now()).toArray();
      return json(rows.map(({node,...o})=>({id:node,outputs:[{...o,state:'ready'}]})));
    }
    if(typeof id!=='string' || !/^orch-loom-[a-f0-9]{64}$/.test(id) || typeof task!=='string' || !task || task.length>128) return invalid();
    if(owner) {
      if(action!=='read') return denied();
      const row=this.one(`SELECT r.name,r.size,r.hash,r.next AS parts ${ready} AND r.task=? AND r.node=?`,Date.now(),task,id);
      if(!row) return error('产物尚未就绪或已过期。',410);
      if(idx===undefined) return json(row);
      if(!Number.isSafeInteger(idx) || idx<0 || idx>=row.parts) return invalid();
      return json(this.one('SELECT data FROM orch_return_parts WHERE task=? AND idx=?',task,idx));
    }
    if(action!=='part' || typeof v.token!=='string' || !/^orch_node_[a-f0-9]{48}$/.test(v.token)) return denied();
    const hex=await sha256Hex(new TextEncoder().encode(v.token));
    const response=this.storage.transactionSync(()=>this.append(v,hex));
    if(response.ok && idx===0) await this.scheduleExpiry();
    return response;
  }
  append({node_id:id,task,created,idx,size,hash,data},hex) {
    const node=this.one('SELECT profile_json FROM nodes WHERE node_id=? AND token_sha256=? AND online=1',id,hex);
    if(!node) return denied();
    const grants=JSON.parse(node.profile_json).tags;
    if(!Array.isArray(grants) || !grants.includes('loom-managed-v1')) return denied();
    const t=this.one(`SELECT created_at_ms,record_json FROM tasks WHERE task_id=? AND assigned_node_id=?
      AND state IN ('dispatched','running')`,task,id);
    if(!t || created!==t.created_at_ms) return denied();
    const {req:r}=JSON.parse(t.record_json),p=r.payload;
    const tags=new Set(r.required_tags?.map(tag=>tag.toLowerCase()));
    const bundle=tags.has('loom-bundle-v1');
    if(r.pinned_node_id!==id || !r.requires_approval || p.kind!=='build_test' || !grants.includes(bundle?'loom-bundle-v1':'loom-output-v1') ||
        bundle===tags.has('loom-output-v1')) return denied();
    const command=p.command.split(/[\\/]/).at(-1).replace(/\.exe$/,'');
    const name=bundle?'orch-out.zip':command!=='cargo' && outputPath({...p,command});
    if(!name || !Number.isSafeInteger(idx) || idx<0 || !Number.isSafeInteger(size) || size<1 || size>(bundle?64*1024*1024:limit) ||
        idx*chunk>=size || typeof hash!=='string' || !/^[a-f0-9]{64}$/.test(hash) ||
        !decodeBase64(data,Math.min(chunk,size-idx*chunk))) return invalid();
    if(idx===0) this.expire();
    const row=this.one('SELECT * FROM orch_returns WHERE task=?',task);
    if(row ? row.node!==id || row.expires<=Date.now() || row.size!==size || row.hash!==hash || row.next!==idx : idx!==0) return invalid();
    if(!row) {
      if(returnQueueFull(this.sql,size)) return error('回传队列已满。',429);
      this.sql.exec('INSERT INTO orch_returns(task,node,name,expires,size,hash) VALUES(?,?,?,?,?,?)',task,id,name,Date.now()+ttl,size,hash);
    }
    this.sql.exec('INSERT INTO orch_return_parts VALUES(?,?,?)',task,idx,data);
    this.sql.exec('UPDATE orch_returns SET next=next+1 WHERE task=?',task);
    return json({ok:true});
  }
}
