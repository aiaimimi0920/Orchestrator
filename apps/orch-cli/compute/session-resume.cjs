'use strict';

const fs=require('node:fs/promises');
const {join}=require('node:path');
const {homedir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {check,sha}=require('./io.cjs');
const {provider}=require('./lifecycle.cjs');
const {coldController}=require('./cold-wake.cjs');

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const valid=(pattern,v)=>typeof v==='string' && pattern.test(v);

// Operator-owned inventory, never a session link supplied by a Hub, build or model response.
function target({origin,workspace},pin,b) {
  const name=provider(pin);
  check(name && b?.node_id===pin && b.origin===origin && b.workspace===workspace &&
    /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(origin) && new URL(origin).origin===origin &&
    valid(digest,workspace) && valid(uuid,b.thread) && valid(digest,b.launcher) && valid(digest,b.binary),
    '原会话绑定与工作区、设备或程序摘要不匹配');
  const project=pin.slice(`orch-cloud-${name}-`.length+33);
  const url=name==='antigravity_remote'?`https://antigravity.google.com/remote/${b.thread}?project=${project}`:
    name==='muse_vm'?`https://muse.ai/thread/${b.thread}`:`https://chatgpt.com/local/${b.thread}`;
  return Object.freeze({origin,workspace,node_id:pin,provider:name,thread:b.thread,url,launcher:b.launcher,binary:b.binary});
}

function message(t,nonce) {
  return `Orch 原机重连验收 ${nonce}。仅在本会话原 Linux x86_64 环境，复用上次私有 HOME、工具链和原有缓存。`+
    `设备 ${t.node_id}。先核实原 .orch 设备目录锁空闲、node.json 是非链接普通文件（不读取内容），`+
    `缓存 orch-node-${t.binary} 与文件名摘要相符，原 Python 启动器 SHA256=${t.launcher}；`+
    `可在原工作目录、HOME 和 /tmp 的本人 Orch 临时文件中按摘要定位启动器。任一不符即停止并报告。`+
    `仅执行一次前台 timeout -s INT -k 12 210 python3 -I "$launcher" '${t.origin}/w/${t.workspace}' '${t.node_id}' '${t.binary}' --managed 。`+
    `只连接原 Hub，等待前台结束；不安装、不配对、不改配置、不批准权限、不重试、不主动编译、不输出凭据。`+
    `最终仅报告本次编号、是否启动、退出码、锁是否释放、状态是否保留或阻塞原因。`;
}

const claimKey=({origin,workspace},pin,heartbeat)=>sha(JSON.stringify([origin,workspace,pin,heartbeat]));

// Read-only diagnosis, never a substitute for exclusive creation in reserve().
async function checkUnclaimed(dir,transport,pin,heartbeat) {
  const key=claimKey(transport,pin,heartbeat);
  for(const suffix of ['.after-exit.claim','.claim']) {
    const file=join(dir,key+suffix);
    const st=await fs.lstat(file).catch(e=>{if(e.code!=='ENOENT') throw e;});
    if(!st) continue;
    check(st.isFile() && st.nlink===1 && st.size===36,'离线占位记录异常，勿重放');
    const id=await fs.readFile(file,'utf8');
    check(valid(uuid,id),'离线占位编号异常，勿重放');
    throw Error(`本次离线已发起续接 ${id}，请核实原会话，勿重放`);
  }
}

async function reserve(dir,key,nonce,afterExit) {
  let file=join(dir,key+'.claim');
  if(afterExit!==undefined) {
    // Explicit operator attestation, never a retry timer. Preserve both records.
    check(valid(uuid,afterExit),'需要已核实退出的原请求编号');
    const info=await fs.lstat(file).catch(e=>{if(e.code!=='ENOENT') throw e;});
    check(info?.isFile() && info.size===36 && await fs.readFile(file,'utf8')===afterExit,
      '退出回执与本设备当前离线记录不符');
    check(Date.now()-info.mtimeMs>=300000,'原观察窗口尚未结束');
    file=join(dir,key+'.after-exit.claim');
  }
  try {await fs.writeFile(file,nonce,{mode:0o600,flag:'wx'});}
  catch(e) {if(e.code==='EEXIST') throw Error('本次离线已发起续接，请核实原会话，勿重放');throw e;}
}

// An embedded host can await a trusted delivery receipt. The CLI's one-way
// handoff can attest only to Hub observations, never to a successful send.
async function resume(transport,pin,binding,{dir,dispatch,handoff,afterExit,expected,onAccepted}={}) {
  check(afterExit===undefined || typeof handoff==='function','退出复测仅限显式交接');
  const t=target(transport,pin,binding),{origin,workspace,signal}=transport;
  const {offline,wait}=coldController({origin,workspace,signal,inventory:()=>require('./sdk.cjs').readInventory(transport.request)});
  const baseline=await offline(pin),sessionHash=sha(t.url);
  if(expected) check(expected.identity===sha(JSON.stringify(t)) && expected.heartbeat===baseline.heartbeat &&
    expected.cents===baseline.cents,'原会话绑定、离线基线或估价变化');
  const plan={origin,node_id:pin,provider:t.provider,sessionHash,baseline};
  if(!dispatch && !handoff) return {...plan,state:'offline'};
  check(!dispatch || !handoff,'不可重复选择发送通道');
  const nonce=randomUUID(),key=claimKey(transport,pin,baseline.heartbeat);
  signal?.throwIfAborted();
  await reserve(dir,key,nonce,afterExit);
  signal?.throwIfAborted();
  const started=Date.now(),expires=started+120000;
  const event=Object.freeze({...t,nonce,expires,prompt:message(t,nonce)});
  let turnId;
  if(dispatch) {
    const timer=AbortSignal.timeout(120000),stop=signal?AbortSignal.any([timer,signal]):timer;
    let cancel;
    try {
      const abort=new Promise((_,reject)=>{cancel=()=>reject(stop.reason);stop.addEventListener('abort',cancel,{once:true});});
      const reply=await Promise.race([dispatch(event,stop),abort]);
      check(!stop.aborted && Date.now()<expires && reply?.accepted===true && reply.thread===t.thread && reply.nonce===nonce,'invalid receipt');
      if(t.provider==='codex_cloud' && typeof reply.turnId==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(reply.turnId)) turnId=reply.turnId;
    } catch {signal?.throwIfAborted();throw Error('未确认原会话受理，勿重放');}
    finally {stop.removeEventListener('abort',cancel);}
  } else handoff(event);
  const accepted=dispatch?Date.now():null;
  if(dispatch) await onAccepted?.({delivery:'accepted',started,accepted,baseline,sessionHash,nonce,...(turnId?{turnId}:{})});
  const result=await wait(pin,baseline,accepted??started,null,300000-((accepted??started)-started));
  return {...result,started,accepted,baseline,sessionHash,nonce,delivery:dispatch?'accepted':'unverified'};
}

async function binding(transport,pin) {
  const dir=process.platform==='win32'?join(process.env.LOCALAPPDATA,'OrchCompute','sessions'):join(homedir(),'.orch-compute','sessions');
  const info=await fs.lstat(dir);
  check(info.isDirectory() && (process.platform==='win32' || (info.uid===process.getuid() && !(info.mode&0o077))),'需要私有会话目录');
  const path=join(dir,'bindings.json'),file=await fs.lstat(path);
  check(file.isFile() && file.size<=65536 && (process.platform==='win32' || (file.uid===process.getuid() && !(file.mode&0o077))),'需要私有原会话绑定文件');
  let rows;
  try {rows=JSON.parse(await fs.readFile(path,'utf8'));} catch {throw Error('无法读取原会话绑定');}
  const matches=Array.isArray(rows)?rows.filter(b=>b?.node_id===pin):[];
  check(matches.length===1 && rows.filter(b=>b?.thread===matches[0].thread).length===1,'原会话绑定缺失或不唯一');
  return {dir,b:target(transport,pin,matches[0])};
}
async function run(transport,pin,handoff,host,afterExit) {
  const {dir,b}=await binding(transport,pin);
  const dispatch=host?require('./session-host.cjs').sessionDispatch(host):undefined;
  return resume(transport,pin,b,{dir,handoff,dispatch,afterExit});
}
module.exports={target,resume,run,binding,checkUnclaimed};
