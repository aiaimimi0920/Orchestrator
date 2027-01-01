'use strict';
const net=require('node:net');
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {randomBytes,randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {check,sha,save,connect}=require('./io.cjs');
const {vault,refresh}=require('./login.cjs');
const {createClient}=require('./sdk.cjs');
const {options}=require('./demand.cjs');
const {provider}=require('./lifecycle.cjs');
const {hasDurable,idleThread,sessionDispatch}=require('./session-host.cjs');

const validKey=k=>typeof k==='string' && /^[a-f0-9]{32}$/.test(k);
const pipe=id=>process.platform==='win32'?`\\\\.\\pipe\\orch-demand-${id}`:`\0orch-demand-${id}`;
function home() {
  const base=process.platform==='win32'?join(process.env.LOCALAPPDATA,'OrchCompute'):join(require('node:os').homedir(),'.orch-compute');
  return join(base,'scheduler');
}
async function read(path) {
  const stat=await fs.lstat(path);
  check(stat.isFile() && stat.nlink===1 && stat.size<=65536,'队列记录无效');
  return JSON.parse(await fs.readFile(path,'utf8'));
}
async function transport(signal,store) {
  store??=await vault();
  const initial=await store.read();
  check(initial && !initial.lifecycle,'请先登录标准计算授权');
  if(!initial.refreshToken) return connect(initial,signal);
  let auth=initial,live,rotating;
  const sameGrant=a=>a?.origin===initial.origin && a.workspace===initial.workspace && !a.lifecycle &&
    a.refreshToken===initial.refreshToken && a.refreshExpires===initial.refreshExpires;
  const needsRotation=a=>a.expires<=Date.now()+30000 && a.expires<a.refreshExpires;
  async function rotate() {
    const current=await store.read();
    check(sameGrant(current),'计算身份已变更');
    const next=needsRotation(current)?await refresh(current,signal):current;
    const verified=await connect(next,signal);
    check(!verified.direct,'续授权不能附加直连权限');
    const saved=await store.read();
    check(sameGrant(saved),'计算身份已变更');
    if(next!==current && saved.token===current.token) await store.write(next);
    auth=next;live=verified;
  }
  async function ready() {
    if(!live || needsRotation(auth)) await (rotating??=rotate().finally(()=>{rotating=null;}));
    check(auth.expires>Date.now(),'计算授权过期，请执行 orch login');
    return live;
  }
  // Rotate before a new request, never retry a possibly accepted write on 401.
  return {...await ready(),async request(path,body){return (await ready()).request(path,body);}};
}
async function local(dir) {
  check(typeof dir==='string' && (process.platform!=='win32' || /^C:[\\/]/i.test(dir)),'仅允许本机 C: 绝对路径');
  const path=resolve(dir);
  check((await fs.realpath(path))===path && (await fs.lstat(path)).isDirectory(),'目录含链接或不是本机目录');
  return path;
}
async function write(dir,file,payload) {
  const tmp=join(dir,randomBytes(16).toString('hex')+'.tmp');
  await save(tmp,JSON.stringify(payload,null,2)+'\n');
  // On Windows a concurrent status reader may briefly deny delete sharing.
  // Retry only the atomic publish, never the operation it records.
  for(let n=0;;n++) {
    try {return await fs.rename(tmp,join(dir,file));}
    catch(e) {
      if(process.platform!=='win32' || n>=5 || !['EPERM','EBUSY','EACCES'].includes(e.code)) throw e;
      await delay(20*2**n);
    }
  }
}
function lines(socket,handle) {
  let pending='';socket.setEncoding('utf8');socket.on('error',()=>socket.destroy());
  socket.on('data',data=>{
    pending+=data;
    if(pending.length>32768) return socket.destroy();
    for(let i;(i=pending.indexOf('\n'))>=0;) {
      const line=pending.slice(0,i);pending=pending.slice(i+1);
      try {handle(JSON.parse(line));} catch {socket.destroy();return;}
    }
  });
}
const send=(s,msg)=>s.write(JSON.stringify(msg)+'\n');
async function address(root) {
  const {id}=await read(join(root,'service.json'));
  check(typeof id==='string' && /^[a-f0-9]{64}$/.test(id),'服务地址无效');return pipe(id);
}
async function rpc(root,msg) {
  const path=await address(root);
  return new Promise((ok,fail)=>{
    const s=net.createConnection(path,()=>send(s,msg));
    s.setTimeout(msg.op==='inspect'?150000:5000,()=>s.destroy());
    s.once('close',()=>fail(Error('调度器未确认，请核对原编号')));
    lines(s,result=>{s.destroy();if(result.error) fail(Error(result.error));else ok(result);});
  });
}

// Only the local CLI writes a job. IPC carries an opaque key, never a path,
// shell command, access token, arbitrary browser URL or caller-supplied prompt.
async function enqueue(root,dir,opts,approval,out) {
  const config=options(opts);
  check(typeof approval==='string' && /^[a-f0-9]{32}\.\d{13}\.[a-f0-9]{64}$/.test(approval),'需要按需计划指纹');
  const key=approval.split('.')[0],folder=join(root,key);
  const status=await rpc(root,{op:'status'});
  check(status.running && !status.draining,'调度器未运行');
  const job={dir:await local(resolve(dir)),config,approval,out:out?await local(resolve(out)):folder};
  await fs.mkdir(folder,{mode:0o700});
  await write(folder,'job.json',job);
  await write(folder,'status.json',{key,state:'queued',queued:Date.now()});
  return rpc(root,{op:'submit',key});
}

async function serve({root=home(),authorize=transport,sessionHost,signal}={}) {
  signal?.throwIfAborted();await local(root);
  if(process.platform==='win32' && root===home()) {
    const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    require('node:child_process').execFileSync(ps,['-NoProfile','-NonInteractive','-File',join(__dirname,'edge-host.ps1'),'-Check'],
      {windowsHide:true,timeout:10000,stdio:'pipe'});
  }
  const st=await fs.lstat(root);
  check(process.platform==='win32' || (st.uid===process.getuid() && !(st.mode&0o077)),'调度器需要私有目录');
  const id=randomBytes(32).toString('hex'),queue=[],inflight=new Set();
  let busy=false,draining=false,bridge,waiting,edgeProtocol=null;
  const host={
    async preflight(binding,signal) {
      if(binding.provider==='codex_cloud') {
        await idleThread(sessionHost,binding.thread,signal);
        return;
      }
      if(sessionHost?.originalPage) return;
      check(bridge,'Edge 原会话扩展未连接');
      check(edgeProtocol===2,'请在 Edge 重新加载 Orch 原会话续接 0.2.0，未发送');
      const {provider,node_id,thread,url}=binding,nonce=randomUUID();
      const timer=AbortSignal.timeout(100000),stop=signal?AbortSignal.any([signal,timer]):timer;
      const reply=await host.dispatch({provider,node_id,thread,url,nonce,inspect:true,expires:Date.now()+100000},stop);
      check(reply?.nonce===nonce && reply.thread===thread && reply.accepted===true,
        'Edge 原会话未就绪，未发送：'+(reply?.reason??'核对扩展版本、页面、草稿和审批'));
    },
    async dispatch(e,stop) {
      if(e.provider==='codex_cloud' || sessionHost?.originalPage) return sessionDispatch(sessionHost)(e,stop);
      check(bridge && !waiting,'浏览器投递不可用');stop.throwIfAborted();
      let cancel;
      try {
        return await new Promise((ok,fail)=>{
          waiting={nonce:e.nonce,ok,fail};cancel=()=>fail(stop.reason);
          stop.addEventListener('abort',cancel,{once:true});send(bridge,e);
        });
      } finally {stop.removeEventListener('abort',cancel);waiting=null;}
    }
  };
  async function inspect(pin,reply) {
    busy=true;
    try {
      const {b}=await require('./session-resume.cjs').binding(await authorize(signal),pin);
      check(b.provider==='codex_cloud' || !sessionHost?.originalPage,'当前宿主不是 Edge');
      await host.preflight(b,signal);
      reply({ready:true,provider:b.provider,sessionHash:sha(b.url),sent:false});
    } catch(err) {reply({error:err.message.slice(0,240)});}
    finally {busy=false;void drain();}
  }
  async function execute(key) {
    const folder=await local(join(root,key));
    await save(join(folder,'claimed'),String(Date.now()));
    const state={key,state:'checking',started:Date.now()};
    const progress=async data=>{Object.assign(state,data);await write(folder,'status.json',state);};
    try {
      await progress({});
      const job=await read(join(folder,'job.json'));
      check(job.approval?.split('.')[0]===key && provider(job.config?.pin),'请求与队列编号不一致');
      const dir=await local(job.dir),out=await local(job.out);
      const client=createClient(await authorize(signal),{sessionHost:host});
      const report=await client.buildDemand(dir,job.config,{approval:job.approval,out,progress});
      await progress({state:'succeeded',completed:Date.now(),report});
    } catch(err) {
      await progress({state:'unconfirmed',completed:Date.now(),error:err.message.slice(0,320)});
    }
  }
  const lock=net.createServer(s=>s.destroy());
  const server=net.createServer(s=>{
    let role;s.setTimeout(5000,()=>s.destroy());
    const reply=msg=>s.end(JSON.stringify(msg)+'\n');
    s.on('close',()=>{if(s===bridge){bridge=null;edgeProtocol=null;waiting?.fail(Error('扩展断开'));}});
    lines(s,msg=>{
      if(role==='edge') {
        if(msg?.edgeProtocol===2 && Object.keys(msg).length===1) {edgeProtocol=2;return;}
        if(waiting && msg?.nonce===waiting.nonce) waiting.ok(msg);
        return;
      }
      if(role) return s.destroy();role='client';
      if(msg.op==='edge' && !bridge && !draining) {bridge=s;role='edge';s.setTimeout(0);return;}
      if(msg.op==='status') return reply({running:true,pid:process.pid,edge:!!bridge,edgeProtocol,durable:hasDurable(sessionHost),busy,queued:queue.length,draining});
      if(msg.op==='inspect') {
        if(busy || draining || !provider(msg.pin)) return reply({error:'仅允许空闲时检查已绑定的原会话'});
        if(provider(msg.pin)==='codex_cloud' && !hasDurable(sessionHost)) return reply({error:'未配置 durable 原线程宿主'});
        s.setTimeout(145000);void inspect(msg.pin,reply);return;
      }
      if(msg.op==='stop') {draining=true;reply({draining});return drain();}
      if(msg.op!=='submit' || !validKey(msg.key) || draining || inflight.has(msg.key) || queue.length>=16) return reply({error:'拒绝重复、无效或超额请求'});
      inflight.add(msg.key);queue.push(msg.key);reply({key:msg.key,state:'queued'});void drain();
    });
  });
  async function drain() {
    if(busy) return;
    busy=true;
    while(queue.length) {
      const key=queue.shift();
      try {await execute(key);} catch(e) {console.error('调度记录不可用，勿重发',key,e.code??'invalid');}
      finally {inflight.delete(key);}
    }
    busy=false;
    if(draining && server.listening) {bridge?.destroy();server.close();lock.close();}
  }
  const listen=(s,path)=>new Promise((ok,fail)=>{s.once('error',fail);s.listen(path,ok);});
  await listen(lock,pipe(sha(root)));
  try {await listen(server,pipe(id));await write(root,'service.json',{id});}
  catch(e){server.close();lock.close();throw e;}
  const close=()=>{draining=true;void drain();};
  const closed=new Promise(ok=>server.once('close',ok));
  signal?.addEventListener('abort',close,{once:true});
  if(signal?.aborted) close();
  return {close,closed};
}
async function command(action,key) {
  const root=home();
  if(action==='serve' && !key) {
    const daemon=await serve();console.log('Orch 调度器已就绪');await daemon.closed;return;
  }
  if(action==='status' && validKey(key)) return read(join(root,key,'status.json'));
  if(action==='inspect' && provider(key)) return rpc(root,{op:'inspect',pin:key});
  check(!key && ['status','stop'].includes(action),'orch scheduler serve|stop|status [KEY]|inspect ID');
  return rpc(root,{op:action});
}
module.exports={serve,home,command,enqueue,rpc,address,lines,send,transport};
