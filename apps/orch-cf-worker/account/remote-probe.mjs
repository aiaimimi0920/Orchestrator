import {decodeBase64,digest,error,json,random,sha256Hex,validHandle} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';

// Separate from nodes, pairing, approvals and the original-device trial. A
// project proxy can claim only a pre-authorized, fixed public Rust probe.
export const probePath='/v1/remote-probe';
const hex=(s,n)=>typeof s==='string' && s.length===n && /^[a-f0-9]+$/.test(s);
const day=86400000,windowMs=15*60000,maxSize=768*1024;
const invalid=()=>error('invalid probe',400),denied=()=>error('probe unavailable',403);
const conflict=()=>error('probe not available',409);
export function probeBinding(env,workspace) {
  const raw=env.ORCH_AG_PROBE_BINDING;
  if(typeof raw!=='string' || raw.length!==145) return;
  const [id,project,proof]=raw.split(':');
  if(id===workspace && hex(id,64) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(project) && validHandle(proof))
    return {project,proof};
}

// An optional operator pin remains a hard gate. Without it only a workspace
// owner's explicit per-slot pin may authorize a request inside the DO.
// The proxy secret itself never
// crosses the Worker/DO boundary. No cookie, URL token or bearer fallback.
export async function remoteProof(req,env,workspace) {
  const binding=probeBinding(env,workspace),secret=req.headers.get('X-Orch-Remote');
  if(!validHandle(secret) || req.headers.has('Authorization') || req.headers.has('Cookie')) return;
  const proof=await digest(secret);
  if(env.ORCH_AG_PROBE_BINDING===undefined || proof===binding?.proof) return proof;
}

export class RemoteProbe {
  constructor(storage) {
    this.storage=storage;
    this.sql=storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orch_remote_probe(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, proof TEXT NOT NULL, slot INTEGER UNIQUE NOT NULL,
      compiler TEXT NOT NULL, expires INTEGER NOT NULL, claimed INTEGER, agent TEXT, ticket TEXT,
      stopped INTEGER, finished INTEGER, size INTEGER, hash TEXT, artifact TEXT)`);
  }
  one(q,...args) {return this.sql.exec(q,...args).toArray()[0];}
  async maintain() {
    this.sql.exec('DELETE FROM orch_remote_probe WHERE expires<=?',Date.now());
    const alarm=await this.storage.getAlarm();
    const {due}=this.one('SELECT MIN(expires) AS due FROM orch_remote_probe');
    if(due!=null && (alarm==null || due<alarm)) await this.storage.setAlarm(due);
  }
  async handle(req,owner,binding) {
    const url=new URL(req.url);
    if(req.method!=='POST' || url.pathname!==probePath || url.search) return denied();
    const incoming=req.headers.get('X-Orch-Remote-Proof');
    if(!owner && (!validHandle(incoming) || (binding && incoming!==binding.proof) ||
        !this.one('SELECT 1 FROM orch_remote_probe WHERE proof=? AND expires>? AND stopped IS NULL',incoming,Date.now()))) return denied();
    const {value:v,status}=await readBoundedJson(req,AbortSignal.timeout(10000),owner?1024:1049600);
    if(status || !v || !hex(v.id,32) || typeof v.project!=='string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.project) || (binding && v.project!==binding.project)) return invalid();
    const {id,project,action,slot,compiler}=v;
    const proof=binding?.proof??(!owner?incoming:action==='arm'?v.proxyDigest:
      this.one('SELECT proof FROM orch_remote_probe WHERE id=? AND project=?',id,project)?.proof);
    if(!validHandle(proof)) return denied();
    const only=(...fields)=>Object.keys(v).every(k=>['id','project','action',...fields].includes(k));
    const row=()=>this.one(`SELECT id,project,slot,compiler,expires,claimed,agent,stopped,finished,size,hash
      FROM orch_remote_probe WHERE id=? AND project=? AND proof=? AND expires>?`,id,project,proof,Date.now());
    if(owner && action==='arm') {
      const now=Date.now();
      if(!only('approved','slot','compiler','proxyDigest') || (binding && 'proxyDigest' in v) || v.approved!==true || !hex(compiler,64) ||
          !Number.isSafeInteger(slot) || slot<=now || slot>now+day) return invalid();
      // Global to this workspace, including across proxy rotation. No overlapping
      // claims and no replacement of stopped, lost-response or completed slots.
      const {n,latest}=this.one('SELECT COUNT(*) AS n,MAX(slot) AS latest FROM orch_remote_probe');
      if(n>=8 || (latest!=null && slot<latest+windowMs) || this.one('SELECT 1 FROM orch_remote_probe WHERE id=?',id)) return conflict();
      this.sql.exec('INSERT INTO orch_remote_probe(id,project,proof,slot,compiler,expires) VALUES (?,?,?,?,?,?)',
        id,project,proof,slot,compiler,slot+day);
      await this.maintain();
      return json(row());
    }
    if(owner) {
      const item=row();
      if(!only() || !item) return denied();
      if(action==='status') return json(item);
      if(action==='stop' && !item.finished && !item.stopped) {
        this.sql.exec('UPDATE orch_remote_probe SET stopped=?,ticket=NULL WHERE id=?',Date.now(),id);
        return json(row());
      }
      if(action==='read' && item.finished) {
        const {artifact}=this.one('SELECT artifact FROM orch_remote_probe WHERE id=?',id);
        const bytes=decodeBase64(artifact,item.size);
        if(!bytes || await sha256Hex(bytes)!==item.hash || !row()) return conflict();
        return json({...item,artifact});
      }
      return conflict();
    }
    if(!hex(compiler,64) || !Number.isSafeInteger(slot)) return invalid();
    if(action==='claim' && only('slot','compiler')) {
      const ticket=random(),pin=await digest(ticket),agent='ag-temp-'+crypto.randomUUID();
      const now=Date.now();
      if(now<slot || now>=slot+windowMs-120000) return conflict();
      const claimed=this.one(`UPDATE orch_remote_probe SET claimed=?,agent=?,ticket=?
        WHERE id=? AND project=? AND proof=? AND slot=? AND compiler=? AND stopped IS NULL
        AND claimed IS NULL AND expires>? RETURNING id`,now,agent,pin,id,project,proof,slot,compiler,now);
      return claimed?json({id,project,slot,agent,ticket,compiler}):conflict();
    }
    if(action!=='result' || !only('slot','compiler','agent','ticket','size','hash','artifact') ||
        !validHandle(v.ticket) || typeof v.agent!=='string' || !hex(v.hash,64) ||
        !Number.isSafeInteger(v.size) || v.size<64 || v.size>maxSize) return invalid();
    const pin=await digest(v.ticket);
    const item=row();
    if(!item || item.agent!==v.agent || item.compiler!==compiler || item.slot!==slot || item.stopped || item.finished ||
        !this.one('SELECT 1 FROM orch_remote_probe WHERE id=? AND ticket=?',id,pin)) return denied();
    const bytes=decodeBase64(v.artifact,v.size);
    if(!bytes || ![127,69,76,70,2,1,1].every((x,i)=>bytes[i]===x) || bytes[18]!==62 || bytes[19]!==0 ||
        !atob(v.artifact).includes('orch-cloud-probe:42:'+item.agent) || await sha256Hex(bytes)!==v.hash) return invalid();
    // Re-check all fences after hashing, including a concurrent owner stop.
    const now=Date.now();
    if(now<item.claimed || now>=slot+windowMs) return conflict();
    const stored=this.one(`UPDATE orch_remote_probe SET finished=?,hash=?,size=?,artifact=?,ticket=NULL
      WHERE id=? AND ticket=? AND proof=? AND stopped IS NULL AND finished IS NULL AND expires>? RETURNING id`,
      now,v.hash,v.size,v.artifact,id,pin,proof,now);
    return stored?json({accepted:true,hash:v.hash}):conflict();
  }
}
