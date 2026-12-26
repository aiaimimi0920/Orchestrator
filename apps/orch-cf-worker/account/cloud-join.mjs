import {digest,error,json,validHandle} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';

export const cloudAssets=typeof __ORCH_CLOUD_ASSETS__==='object'?__ORCH_CLOUD_ASSETS__:null;

const enc=new TextEncoder();
// The browser can remain in the vendor tab long enough for the DO to hibernate.
// Only the encrypted, short-lived pairing code survives; never store a node token.
export class CloudJoins {
  starting=0;

  constructor(storage,masterKey,workspace) {
    this.sql=storage.sql;
    this.masterKey=masterKey;
    this.workspace=workspace;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_cloud_joins (
      id TEXT PRIMARY KEY, expires INTEGER NOT NULL, cipher BLOB NOT NULL, iv BLOB NOT NULL,
      claim TEXT, pin TEXT, attempts INTEGER NOT NULL DEFAULT 0, approved INTEGER NOT NULL DEFAULT 0)`);
  }

  async key() {
    const raw=await crypto.subtle.sign('HMAC',this.masterKey,enc.encode(`orch.cloud.join.v1:${this.workspace}`));
    return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
  }

  expire() {this.sql.exec('DELETE FROM orch_cloud_joins WHERE expires<=?',Date.now());}
  remove(id) {this.sql.exec('DELETE FROM orch_cloud_joins WHERE id=?',id);}

  async handle(req,owner,hub,admin) {
    if(!cloudAssets || req.method!=='POST' || new URL(req.url).search) return error('not found',404);
    const {value:v,status}=await readBoundedJson(req,AbortSignal.timeout(10000),1024);
    const invalid=()=>error('无效的设备授权。',400);
    if(status || !v || typeof v!=='object' || Array.isArray(v)) return invalid();
    const {action,node_id}=v;
    const only=(...fields)=>Object.keys(v).every(k=>fields.includes(k));
    if(owner && action==='start') {
      if(!only('action','provider','key','environment')) return invalid();
      this.expire();
      if(this.sql.exec('SELECT COUNT(*) AS n FROM orch_cloud_joins').one().n+this.starting>=12)
        return error('待确认设备过多，请稍后重试。',429);
      this.starting++;
      try {
        const response=await hub.fetch(new Request('https://hub.internal/v1/builds',{
          method:'POST',headers:{Authorization:`Bearer ${admin}`,'Content-Type':'application/json'},
          body:JSON.stringify({...v,action:'pair_cloud'})}));
        if(!response.ok) return error('无法开始设备授权，请复核环境配置。',response.status);
        const {node_id:id,pairing_code:code,expires_at_ms:expires}=await response.json();
        if(!/^orch_cloud_[0-9a-f]{48}$/.test(code) || !Number.isSafeInteger(expires) || expires<=Date.now()) return invalid();
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(`${id}:${expires}`)},await this.key(),enc.encode(code));
        this.sql.exec('INSERT INTO orch_cloud_joins(id,expires,cipher,iv) VALUES (?,?,?,?)',id,expires,cipher,iv.buffer);
        return json({node_id:id,expires_at_ms:expires,assets:cloudAssets});
      } finally {this.starting--;}
    }
    if(typeof node_id!=='string') return invalid();
    const gone=()=>error('设备授权已失效，请重新添加。',410);
    if(!owner && (action!=='claim' || !only('action','node_id','secret') || !validHandle(v.secret))) return invalid();
    const claim=owner?null:await digest(v.secret);
    // No awaits between checking the identity and consuming or updating the row.
    const item=this.sql.exec('SELECT * FROM orch_cloud_joins WHERE id=? AND expires>?',node_id,Date.now()).toArray()[0];
    if(!item) return gone();
    if(owner) {
      if(action==='cancel' && only('action','node_id') && !item.approved) {
        this.remove(node_id); return json({cancelled:true});
      }
      if(action!=='approve' || !only('action','node_id','pin') || typeof v.pin!=='string' || !/^\d{8}$/.test(v.pin)) return invalid();
      if(!item.claim) return error('云端尚未请求授权。',409);
      if(item.pin!==v.pin) {
        if(!item.approved && item.attempts>=2) {this.remove(node_id);return gone();}
        if(!item.approved) this.sql.exec('UPDATE orch_cloud_joins SET attempts=attempts+1 WHERE id=?',node_id);
        return error('设备码不匹配，请核对云端输出。',409);
      }
      this.sql.exec('UPDATE orch_cloud_joins SET approved=1 WHERE id=?',node_id);
      return json({approved:true});
    }
    if(!item.claim) {
      item.claim=claim;
      item.pin=String(crypto.getRandomValues(new Uint32Array(1))[0]%100000000).padStart(8,'0');
      this.sql.exec('UPDATE orch_cloud_joins SET claim=?,pin=? WHERE id=?',claim,item.pin,node_id);
    }
    if(item.claim!==claim) return error('该命令已在其他进程运行。',409);
    if(!item.approved) return json({pin:item.pin});
    this.remove(node_id);
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:item.iv,additionalData:enc.encode(`${node_id}:${item.expires}`)},await this.key(),item.cipher);
    return json({pairing_code:new TextDecoder().decode(plain)});
  }
}
