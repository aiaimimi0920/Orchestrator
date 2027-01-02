import {error,json} from './identity.mjs';

const invalid=()=>error('工程文件或调度参数无效。',400);
const changed=()=>error('启动器或工程状态已变更，请核对原设备。',409);
const key=s=>typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  b=>b.toString(16).padStart(2,'0')).join('');
const hashKey=h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h);
const blockSize=131072, maxSource=8*1024*1024, ttl=300000;
const largeLimit=128*1024*1024, largeTtl=1800000;

// Only named source files. No archives, executable bits, hidden config or link metadata.
export function validFiles(files,chunked,large,stream) {
  if(!Array.isArray(files) || !files.length || files.length>(chunked?512:64)) return false;
  let bytes=0,previous='',blocks=0;
  for(const item of files) {
    if(!Array.isArray(item) || item.length!==2) return false;
    const [path,data]=item;
    if(typeof path!=='string' || path<=previous || path.length>180 ||
       !/^(?:[a-zA-Z0-9_-]+\/){0,8}(?:Cargo\.(?:toml|lock)|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:rs|c|cpp|h|hpp))$/.test(path) ||
       /(?:^|\/)(?:target|node_modules)\//.test(path)) return false;
    previous=path;
    if(chunked) {
      if(!Array.isArray(data) || data.length>(stream?4096:large?1024:64) || !data.every(hashKey)) return false;
      blocks+=data.length;
      continue;
    }
    if(typeof data!=='string') return false;
    try {
      const raw=atob(data);
      bytes+=raw.length;
      if(bytes>262144 || btoa(raw)!==data || raw.includes('\0')) return false;
      new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(raw,c=>c.charCodeAt(0)));
    } catch {return false;}
  }
  return chunked?blocks>0 && blocks<=(stream?4608:large?1536:576):bytes>0;
}

export class CloudProjects {
  constructor(sql,bucket,workspace) {
    this.sql=sql;
    this.bucket=bucket;
    this.prefix=`orch-staging/compute/${workspace}/`;
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_launchers(id TEXT PRIMARY KEY,session TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_sync(id TEXT PRIMARY KEY,session TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_extended(id TEXT PRIMARY KEY REFERENCES orch_sync(id) ON DELETE CASCADE, session TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_stream(id TEXT PRIMARY KEY REFERENCES orch_sync(id) ON DELETE CASCADE, session TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_blocks(id TEXT NOT NULL,session TEXT NOT NULL,hash TEXT NOT NULL,
      data TEXT NOT NULL,size INTEGER NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(id,session,hash))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_projects(id TEXT PRIMARY KEY,session TEXT NOT NULL,
      digest TEXT NOT NULL, files TEXT, state TEXT NOT NULL, expires INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS orch_prices(id TEXT PRIMARY KEY,cents INTEGER,minutes INTEGER,at_ms INTEGER NOT NULL)`);
  }
  one(sql,...args) {return this.sql.exec(sql,...args).toArray()[0];}
  extended(id,session) {
    return this.one('SELECT 1 FROM orch_extended WHERE id=? AND (? IS NULL OR session=?)',id,session??null,session??null);
  }
  expire(now) {
    this.sql.exec(`DELETE FROM orch_projects WHERE expires<=? OR NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)`,now);
    this.sql.exec('DELETE FROM orch_launchers WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)');
    this.sql.exec('DELETE FROM orch_sync WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)');
    this.sql.exec('DELETE FROM orch_blocks WHERE expires<=? OR NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)',now);
    this.sql.exec('DELETE FROM orch_prices WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE node_id=id)');
  }
  policy({node_id:id,cents,minutes}) {
    if(![cents,minutes].every(x=>x===null || (Number.isSafeInteger(x) && x>=0 && x<=1000000))) return invalid();
    this.sql.exec('INSERT OR REPLACE INTO orch_prices VALUES(?,?,?,?)',id,cents,minutes,Date.now());
    return json({ok:true});
  }
  active(id,session,now,chunked) {
    this.expire(now);
    return (!chunked || this.one('SELECT 1 FROM orch_sync WHERE id=? AND session=?',id,session)) &&
      this.one(`SELECT 1 FROM orch_launchers l JOIN orch_standby s USING(id) JOIN nodes n ON n.node_id=l.id
      WHERE l.id=? AND l.session=? AND n.online=1 AND s.mode='active' AND s.seen BETWEEN ? AND ?
      AND (s.intent IS NULL OR s.deadline<=?)`,id,session,now-44999,now,now);
  }
  supports(id,session,large,format) {
    return typeof large==='boolean' && (!large || (this.bucket && this.extended(id,session))) &&
      (format===2 || (format===3 && large && this.one('SELECT 1 FROM orch_stream WHERE id=? AND session=?',id,session)));
  }
  async put({node_id:id,session,blocks,large=false,format=2}) {
    if(!key(session) || !Array.isArray(blocks) || !blocks.length || blocks.length>128) return invalid();
    let bytes=0;
    const rows=[];
    for(const item of blocks) {
      if(!Array.isArray(item) || item.length!==2 || !hashKey(item[0]) || typeof item[1]!=='string') return invalid();
      const [hash,data]=item;
      let raw;
      try {raw=atob(data);} catch {return invalid();}
      bytes+=raw.length;
      if(!raw.length || bytes>(format===3?262144:blockSize) || raw.includes('\0') || btoa(raw)!==data ||
          await sha(Uint8Array.from(raw,c=>c.charCodeAt(0)))!==hash) return invalid();
      rows.push([hash,data,raw.length]);
    }
    if(!this.active(id,session,Date.now(),true) || !this.supports(id,session,large,format)) return changed();
    const withinQuota=()=>{
      const used=this.one(`SELECT count(*) AS n,coalesce(sum(size),0) AS bytes,
        count(CASE WHEN size<=131072 THEN 1 END) AS small_n,
        coalesce(sum(CASE WHEN size<=131072 THEN size ELSE 0 END),0) AS small_bytes,
        coalesce(sum(CASE WHEN data<>'' THEN size ELSE 0 END),0) AS inline_bytes FROM orch_blocks`);
      const fresh=rows.filter(([hash])=>!this.one('SELECT 1 FROM orch_blocks WHERE id=? AND session=? AND hash=?',id,session,hash));
      const small=fresh.filter(r=>r[2]<=blockSize);
      return used.n+fresh.length<=12288 && used.bytes+fresh.reduce((n,r)=>n+r[2],0)<=2**31 &&
        used.small_n+small.length<=6144 && used.small_bytes+small.reduce((n,r)=>n+r[2],0)<=4*largeLimit &&
        used.inline_bytes+fresh.reduce((n,r)=>n+(large && r[2]>=65536?0:r[2]),0)<=8*maxSource;
    };
    if(!withinQuota()) return error('工程缓存已满。',429);
    if(large) {
      for(const row of rows) if(row[2]>=65536) {
        const data=Uint8Array.from(atob(row[1]),c=>c.charCodeAt(0));
        if(!await this.bucket.put(`${this.prefix}${id}/${session}/${row[0]}`,data)) return changed();
        row[1]=''; // SQL keeps the authoritative membership and expiration only.
      }
    }
    const now=Date.now();
    if(!this.active(id,session,now,true) || !this.supports(id,session,large,format)) return changed();
    if(large && !withinQuota()) return error('工程缓存已满。',429);
    for(const row of rows) this.sql.exec(`INSERT INTO orch_blocks VALUES(?,?,?,?,?,?) ON CONFLICT(id,session,hash)
      DO UPDATE SET expires=max(expires,excluded.expires)`,id,session,...row,now+(large?largeTtl:ttl));
    return json({ok:true});
  }
  async blocks({node_id:id,session,hashes,digest,large=false,format=2},owner,now) {
    if(!key(session) || !Array.isArray(hashes) || !hashes.length || hashes.length>(owner?(format===3?4608:large?1536:576):128) ||
       !hashes.every(hashKey) || new Set(hashes).size!==hashes.length) return invalid();
    if(owner) {
      if(!this.active(id,session,now,true) || !this.supports(id,session,large,format)) return changed();
      const known=new Set(this.sql.exec('SELECT hash FROM orch_blocks WHERE id=? AND session=?',id,session).toArray().map(r=>r.hash));
      return json({missing:hashes.filter(h=>!known.has(h))});
    }
    if(!hashKey(digest)) return invalid();
    const row=this.one(`SELECT files FROM orch_projects WHERE id=? AND session=? AND digest=? AND state='pending' AND expires>?`,id,session,digest,now);
    if(!row) return changed();
    const manifest=JSON.parse(row.files);
    if(manifest.format!==2 && manifest.format!==3) return changed();
    const allowed=new Set(manifest.files.flatMap(([,parts])=>parts)),blocks=[];
    let bytes=0;
    for(const hash of hashes) {
      if(!allowed.has(hash)) return changed();
      const block=this.one('SELECT size,data FROM orch_blocks WHERE id=? AND session=? AND hash=? AND expires>?',id,session,hash,now);
      if(!block) return changed();
      if(bytes+block.size>(manifest.format===3?262144:blockSize)) break;
      if(!block.data) {
        const object=await this.bucket.get(`${this.prefix}${id}/${session}/${hash}`);
        if(!object || object.size!==block.size) return changed();
        const data=new Uint8Array(await object.arrayBuffer());
        if(await sha(data)!==hash || !this.one(`SELECT 1 FROM orch_projects WHERE id=? AND session=? AND digest=?
            AND state='pending' AND expires>?`,id,session,digest,Date.now())) return changed();
        let raw='';
        for(let i=0;i<data.length;i+=8192) raw+=String.fromCharCode(...data.subarray(i,i+8192));
        block.data=btoa(raw);
      }
      blocks.push([hash,block.data]);bytes+=block.size;
    }
    // A long transfer occupies the launcher poll loop. Only verified reads for
    // its pending job can refresh liveness, never the owner's status queries.
    this.sql.exec(`UPDATE orch_standby SET seen=? WHERE id=? AND mode='active' AND EXISTS
      (SELECT 1 FROM orch_launchers WHERE id=? AND session=?)`,Date.now(),id,id,session);
    return json({blocks});
  }
  async stage({node_id:id,files,digest,session,format=1,large=false},allow=()=>true) {
    const stream=format===3,chunked=format===2 || stream,chunk=stream?262144:blockSize;
    if(!key(session)||(!chunked && format!==1)||typeof large!=='boolean'||(large && !chunked)||(stream && !large)||!validFiles(files,chunked,large,stream)) return invalid();
    const packed=JSON.stringify(chunked?{format,files}:files);
    if(await sha(new TextEncoder().encode(packed))!==digest) return invalid();
    // No await between revalidation and enqueue. A replacement VM must never inherit pending files.
    const now=Date.now();
    if(!allow() || !this.active(id,session,now,chunked) || (chunked && !this.supports(id,session,large,format))) return changed();
    const expires=now+(large?largeTtl:ttl);
    const pending=this.one("SELECT digest FROM orch_projects WHERE id=? AND state='pending'",id);
    if(pending) return pending.digest===digest?json({digest}):changed();
    if(this.one('SELECT count(*) AS n FROM orch_projects WHERE files IS NOT NULL').n>=4) return error('工程队列已满。',429);
    if(chunked) {
      const sizes=new Map(this.sql.exec('SELECT hash,size FROM orch_blocks WHERE id=? AND session=?',id,session).toArray().map(r=>[r.hash,r.size]));
      let total=0;
      for(const [,parts] of files) for(const [i,h] of parts.entries()) {
        const size=sizes.get(h);
        if(!size) return changed();
        total+=size;
        if(total>(stream?2**30:large?largeLimit:maxSource) || size>chunk || (i<parts.length-1 && size!==chunk)) return invalid();
      }
      this.sql.exec('UPDATE orch_blocks SET expires=max(expires,?) WHERE id=? AND session=? AND hash IN (SELECT value FROM json_each(?))',
        expires,id,session,JSON.stringify(files.flatMap(([,parts])=>parts)));
    }
    this.sql.exec("INSERT OR REPLACE INTO orch_projects VALUES(?,?,?,?,'pending',?)",id,session,digest,packed,expires);
    return json({digest});
  }
  poll({node_id:id,session,mode,sync,extended,stream},now) {
    if(key(session) && sync===2) {
      this.sql.exec('DELETE FROM orch_blocks WHERE id=? AND session<>?',id,session);
      this.sql.exec('INSERT OR REPLACE INTO orch_sync VALUES(?,?)',id,session);
      if(extended===true) this.sql.exec('INSERT OR REPLACE INTO orch_extended VALUES(?,?)',id,session);
      if(extended===true && stream===true) this.sql.exec('INSERT OR REPLACE INTO orch_stream VALUES(?,?)',id,session);
    } else {
      this.sql.exec('DELETE FROM orch_sync WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_blocks WHERE id=?',id);
      this.sql.exec(`DELETE FROM orch_projects WHERE id=? AND files LIKE '{%'`,id);
    }
    if(!key(session)) {
      this.sql.exec('DELETE FROM orch_launchers WHERE id=?',id);
      this.sql.exec('DELETE FROM orch_projects WHERE id=?',id);
      return null;
    }
    this.sql.exec('DELETE FROM orch_projects WHERE id=? AND session<>?',id,session);
    this.sql.exec('INSERT OR REPLACE INTO orch_launchers VALUES(?,?)',id,session);
    if(mode!=='active') return null;
    const row=this.one(`SELECT digest,files FROM orch_projects WHERE id=? AND session=? AND expires>? AND state='pending'`,id,session,now);
    if(!row) return null;
    const packed=JSON.parse(row.files);
    if(packed.format===3 && !this.supports(id,session,true,3)) {
      this.sql.exec("UPDATE orch_projects SET files=NULL,state='failed' WHERE id=?",id);
      return null;
    }
    return {digest:row.digest,...(Array.isArray(packed)?{files:packed}:packed)};
  }
  receipt({node_id:id,session,digest,result},owner,now) {
    if(!key(session)||typeof digest!=='string'||!/^[0-9a-f]{64}$/.test(digest)) return invalid();
    const row=this.one('SELECT state FROM orch_projects WHERE id=? AND session=? AND digest=? AND expires>?',id,session,digest,now);
    if(!row) return changed();
    if(owner) return json({digest,state:row.state});
    if(!['ready','cached','failed'].includes(result)) return changed();
    if(row.state===result) return json({ok:true});
    if(row.state!=='pending') return changed();
    this.sql.exec('UPDATE orch_projects SET files=NULL,state=? WHERE id=?',result,id);
    return json({ok:true});
  }
}
