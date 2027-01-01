'use strict';
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {vault}=require('./login.cjs');
const {check,sha}=require('./io.cjs');
const {readCheckpoint}=require('./finish.cjs');
const {connect,createClient}=require('./sdk.cjs');

const ttl=10000,maxAge=1200000;
const hex=()=>randomBytes(16).toString('hex');
const authHash=auth=>sha(JSON.stringify([auth.origin,auth.workspace,auth.lifecycle,auth.expires,auth.token]));
const stateStore=()=>require('./finish-store.cjs');
const busy=e=>/^database is (locked|busy)/i.test(e.message);
const transient=e=>['TimeoutError','AbortError'].includes(e.name) || ['fetch failed','terminated'].includes(e.message) || /^Hub HTTP (408|429|5\d\d)$/.test(e.message);
const pending=new Set(['awaiting_approval','task_running','artifact_pending','launcher_unavailable']);
const stopped=new Set(['launcher_changed','reauth','reclaimed','authorization_unavailable','output_integrity']);
const folderName=/^result-[a-f0-9]{32}$/;
const childEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|localappdata|home|userprofile|tmp|temp|tmpdir)$/i.test(k)));
function child(mode,folder,deadline,detached=false) {
  return spawn(process.execPath,[__filename,mode,folder,...(deadline===undefined?[]:[String(deadline)])],
    {env:childEnv(),stdio:'ignore',detached,windowsHide:true});
}
async function launch(folder,deadline) {
  const p=child('watch',folder,deadline,true);
  await once(p,'spawn');
  p.unref();
}
async function watch(folder,deadline) {
  let record;
  while(Date.now()<deadline) {
    try {({record}=await readCheckpoint(folder));break;}
    catch(e) {if(e.code!=='ENOENT') throw e;}
    await delay(250);
  }
  if(!record) ({record}=await readCheckpoint(folder));
  check(record.background?.deadline===deadline,'invalid_worker_state');
  // A child killed after a confirmed submit is restarted without replaying it.
  // A competing supervisor exits normally once one worker settles the record.
  for(let n=0;n<8;n++) {
    const [exit]=await once(child('run',folder),'exit');
    if(exit===0) return;
    if(Date.now()>=deadline+ttl) break;
    await delay(Math.min(4000,250*2**n));
  }
  throw Error('worker_restart_limit');
}
async function readFile(path,limit) {
  const st=await fs.lstat(path);
  check(st.isFile() && st.nlink===1 && st.size<=limit,'output_integrity');
  return fs.readFile(path);
}
async function verified(folder,record,attempt) {
  try {
    check(folderName.test(attempt),'output_integrity');
    const dir=join(folder,attempt);
    check((await fs.lstat(dir)).isDirectory(),'output_integrity');
    const report=JSON.parse(await readFile(join(dir,'report.json'),8192));
    const [t]=report.tasks;
    check(report.folder===dir && report.key===record.key && report.digest===record.digest && report.tasks.length===1 &&
      t.id===record.task && t.node_id===record.node_id && (report.ok===(t.state==='succeeded')),'output_integrity');
    if(report.ok) {
      check(t.exit_code===0 && t.name===record.name && t.file===record.task+'.bin' && /^[a-f0-9]{64}$/.test(t.sha256),'output_integrity');
      const data=await readFile(join(dir,t.file),16*1024*1024);
      check(data.length===t.bytes && sha(data)===t.sha256,'output_integrity');
    }
    const logs=JSON.parse(await readFile(join(dir,record.task+'.events.json'),16*1024*1024));
    check(Array.isArray(logs) && logs.length<=64 && logs.every(e=>e.task_id===record.task && typeof e.message==='string'),'output_integrity');
    return report;
  } catch {throw Error('output_integrity');}
}
async function credential(record) {
  const auth=await (await vault()).read().catch(()=>null);
  check(auth && auth.origin===record.origin && auth.workspace===record.workspace && auth.lifecycle===record.node_id &&
    auth.expires>=record.background.deadline && auth.expires>Date.now() && authHash(auth)===record.background.authHash,'authorization_unavailable');
  return auth;
}
async function run(path) {
  const {folder,record}=await readCheckpoint(path),deadline=record.background?.deadline;
  check(deadline,'invalid_worker_state');
  const {store,terminal}=stateStore(),db=store(folder,record);
  const owner=process.pid+':'+hex();
  const abort=new AbortController();
  let timer,renewal,held=false;
  try {
    while(!terminal.has(db.get().state) && !(held=db.acquire(owner,ttl))) await delay(500);
    if(!held) return;
    const update=(state,reason)=>check(db.update(owner,state,reason),'lease_lost');
    const renew=()=>check(db.renew(owner,ttl),'lease_lost');
    const active=()=>{abort.signal.throwIfAborted();check(Date.now()<deadline,'deadline');renew();};
    renewal=setInterval(()=>{try {renew();} catch(e) {abort.abort(e);}},Math.floor(ttl/4));
    if(Date.now()<deadline) timer=setTimeout(()=>abort.abort(Error('deadline')),deadline-Date.now());
    let client,backoff=250,report;
    for(;;) {
      const row=db.get();
      if(Date.now()>=deadline) {update('expired',row.reason??'deadline');return;}
      try {
        active();
        if(!client) {
          const auth=await credential(record);
          active();
          client=createClient(await connect(auth,abort.signal));
        }
        if(!row.attempt) {
          const attempt='result-'+hex();
          await client.finishOutput(record,join(folder,attempt));
          report=await verified(folder,record,attempt);
          active();
          check(db.publish(owner,attempt),'lease_lost');
          backoff=250;
        } else if(!report) report=await verified(folder,record,row.attempt);
        if(!report.ok) {update('blocked','build_failed');return;}
        active();
        const ready=await client.finishPower(record,!!row.intent,async()=>{
          await credential(record);
          active();
          check(db.intent(owner),'lease_lost');
        });
        active();
        if(ready) {update('done','standby_confirmed');return;}
        update('observing',db.get().intent?'standby_unconfirmed':'launcher_not_idle');
      } catch(e) {
        if(e.message==='lease_lost' || abort.signal.reason?.message==='lease_lost' || busy(e)) throw e;
        if(Date.now()>=deadline) {update('expired',db.get().reason??'deadline');return;}
        if(stopped.has(e.message)) {update('blocked',e.message);return;}
        if(db.get().intent) update('observing','standby_unconfirmed');
        else if(pending.has(e.message)) update('waiting',e.message);
        else if(transient(e)) update('waiting','network_unavailable');
        else {update('blocked',/^Hub HTTP (401|403)/.test(e.message)?'authorization_unavailable':'binding_or_protocol_unconfirmed');return;}
      }
      await delay(Math.min(backoff,Math.max(0,deadline-Date.now())));
      backoff=Math.min(4000,backoff*2);
    }
  } finally {
    clearInterval(renewal);clearTimeout(timer);
    try {if(held) db.release(owner);} finally {db.close();}
  }
}
async function status(path) {
  const {folder,record}=await readCheckpoint(path);
  check(record.background,'invalid_worker_state');
  const {store}=stateStore();
  let row;
  try {
    const db=store(folder,record,true);
    try {row=db?.get();} finally {db?.close();}
  } catch(e) {if(!busy(e)) throw e;}
  const {deadline}=record.background;
  const lifecycle={state:row?.state??'queued',reason:row?.reason??null,deadline,task_id:record.task,node_id:record.node_id,
    worker_active:(row?.lease??0)>Date.now(),standby_attempted:!!row?.intent};
  if(row?.attempt) {
    try {return {...await verified(folder,record,row.attempt),lifecycle};}
    catch {return {folder,lifecycle:{...lifecycle,state:'blocked',reason:'output_integrity'}};}
  }
  return {folder,lifecycle};
}
async function wait(path) {
  for(;;) {
    const result=await status(path);
    if(stateStore().terminal.has(result.lifecycle.state)) return result;
    if(Date.now()>result.lifecycle.deadline+ttl) return {...result,lifecycle:{...result.lifecycle,state:'unconfirmed',reason:'worker_not_settled'}};
    await delay(500);
  }
}
async function resume(path) {
  const {folder,record}=await readCheckpoint(path);
  const current=await status(folder);
  if(stateStore().terminal.has(current.lifecycle.state)) return current;
  // Always start a supervisor while the lease window is open. It is harmless
  // when another worker still owns the lease and recovers a killed owner once
  // the lease expires; no credential or remote mutation is performed here.
  if(Date.now()<record.background.deadline) await launch(folder,record.background.deadline);
  return wait(folder);
}
async function background(auth,pin) {
  stateStore(); // Fail before submitting on a Node build without node:sqlite.
  check(auth.lifecycle===pin,'后台收尾仅支持已保存且绑定指定节点的计算授权');
  const binding={authHash:authHash(auth),deadline:Math.min(auth.expires,Date.now()+maxAge)};
  check(binding.deadline>Date.now(),'计算授权已过期');
  await credential({origin:auth.origin,workspace:auth.workspace,node_id:pin,background:binding});
  return {binding,launch:folder=>launch(folder,binding.deadline),wait};
}
if(require.main===module) {
  const [mode,folder,time]=process.argv.slice(2);
  Promise.resolve().then(()=>{
    check(['watch','run'].includes(mode) && typeof folder==='string' && resolve(folder)===folder,'invalid_worker_state');
    if(mode==='run') return run(folder);
    const deadline=Number(time);
    check(Number.isSafeInteger(deadline) && deadline<=Date.now()+maxAge,'invalid_worker_state');
    return watch(folder,deadline);
  }).catch(()=>{process.exitCode=1;});
}
module.exports={background,status,resume};
