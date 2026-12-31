'use strict';
const {createHash,randomBytes}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {homedir}=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {provider}=require('./lifecycle.cjs');

const win=process.platform==='win32';
const check=(ok,why)=>{if(!ok) throw Error(why);};
function checkOrigin(origin) {
  const u=new URL(origin);
  check(u.origin===origin && (u.protocol==='https:' || (u.protocol==='http:' && u.hostname==='127.0.0.1')),'请指定完整 HTTPS 源，不含路径');
}
function validate(auth) {
  checkOrigin(auth.origin);
  check(auth.scope==='compute' && typeof auth.token==='string' && /^orch_compute_\d{13}\.[\w-]{43}\.[\w-]{43}$/.test(auth.token) &&
    typeof auth.workspace==='string' && /^[0-9a-f]{64}$/.test(auth.workspace) && Number.isSafeInteger(auth.expires),'计算凭据无效');
}
async function rpc(origin,path,{token,body,signal}={}) {
  const timeout=AbortSignal.timeout(30000);
  const r=await fetch(origin+'/auth/compute'+path,{method:body?'POST':'GET',redirect:'error',
    signal:signal?AbortSignal.any([timeout,signal]):timeout,headers:{...(token?{Authorization:'Bearer '+token}:{}),
      ...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  if(path==='/logout' && r.status===401) return {revoked:true};
  check(r.ok,`Hub HTTP ${r.status}${r.status===401?'，请重新执行 orch login':''}`);
  const chunks=[];let size=0;
  for await(const b of r.body) {size+=b.length;check(size<=8388608,'Hub 响应过大');chunks.push(b);}
  try {return JSON.parse(Buffer.concat(chunks).toString());} catch {throw Error('Hub 响应格式无效');}
}
async function connectCompute(auth,signal) {
  validate(auth);
  const {origin,workspace,token,expires}=auth;
  check(expires>Date.now(),'计算授权过期，请执行 orch login');
  const s=await rpc(origin,'/session',{token,signal});
  check(s.workspace===workspace && s.scope==='compute' && s.expires===expires,'计算授权已变更');
  check(s.lifecycle===auth.lifecycle && (s.lifecycle===undefined || provider(s.lifecycle)),'生命周期授权已变更');
  return {origin,workspace,signal,direct:s.direct===true,lifecycle:s.lifecycle,request(path,body){
    check(/^\/v1\/[a-z0-9_/?=&-]+$/.test(path),'请求路径无效');
    return rpc(origin,path,{token,body,signal});
  }};
}

// Windows: credentials travel over stdin/stdout only. No key or plaintext in argv.
function protect(text,read) {
  if(!win) return text;
  const command=`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;
    $b=[Convert]::FromBase64String([Console]::In.ReadToEnd());
    [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${read?'Unprotect':'Protect'}($b,$null,'CurrentUser')))`;
  const r=spawnSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo','-NonInteractive','-NoProfile','-Command',command],{input:read?text:Buffer.from(text).toString('base64'),
      encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:16384});
  check(r.status===0 && r.stdout,'无法访问当前用户的 Windows DPAPI');
  return read?Buffer.from(r.stdout,'base64').toString():r.stdout;
}
async function vault() {
  const dir=join(win?process.env.LOCALAPPDATA:homedir(),win?'OrchCompute':'.orch-compute');
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const safe=st=>win || (st.uid===process.getuid() && !(st.mode&0o077));
  const st=await fs.lstat(dir);
  check(st.isDirectory() && safe(st),'计算凭据目录权限不安全');
  const path=join(dir,win?'login.dpapi':'login.json');
  return {async read(){
    const file=await fs.lstat(path).catch(e=>{if(e.code!=='ENOENT') throw e;});
    if(!file) return null;
    check(file.isFile() && file.nlink===1 && file.size<16384 && safe(file),'凭据文件无效或权限不安全');
    let auth;
    try {auth=JSON.parse(protect(await fs.readFile(path,'utf8'),true));} catch {throw Error('无法读取计算凭据');}
    if(auth!==null) validate(auth);
    return auth;
  },async write(auth){
    const tmp=path+'.'+randomBytes(16).toString('hex');
    await fs.writeFile(tmp,protect(JSON.stringify(auth),false),{mode:0o600,flag:'wx'});
    await fs.rename(tmp,path);
  }};
}
async function login(origin,notify,signal,lifecycle) {
  checkOrigin(origin);
  check(lifecycle===undefined || provider(lifecycle),'请指定完整云编译设备编号');
  const proof=randomBytes(32).toString('base64url'),until=Date.now()+300000;
  const prefix=lifecycle?`orch-life:${lifecycle}`:'orch-cli';
  const code=until+'.'+createHash('sha256').update(`${prefix}:${origin}:${until}:${proof}`).digest('base64url');
  notify({url:origin+'/#settings',code:lifecycle?`life.${code}.${lifecycle}`:code});
  while(Date.now()<until) {
    const r=await rpc(origin,'/exchange',{body:{proof,until,lifecycle},signal});
    if(r.pending===true) {await delay(3000,null,{signal});continue;}
    check(r.lifecycle===lifecycle,'授权设备不匹配');
    const auth={origin,token:r.token,workspace:r.workspace,expires:r.expires,scope:r.scope,...(lifecycle?{lifecycle}:{})};
    validate(auth);
    check(auth.token.startsWith('orch_compute_'+code+'.') && auth.expires>Date.now(),'授权回执不匹配');
    return auth;
  }
  throw Error('授权码已过期');
}
async function manage(action,origin,lifecycle) {
  const store=await vault(),old=await store.read();
  if(action==='logout') {
    if(old && old.expires>Date.now()) {
      const r=await rpc(old.origin,'/logout',{token:old.token,body:{}});
      check(r.revoked===true,'撤销未确认');
    }
    if(old) await store.write(null);
    console.log('已退出计算授权');return;
  }
  check(!old || old.expires<=Date.now(),'已有计算授权，请先执行 orch logout');
  const auth=await login(origin,({url,code})=>{
    if(lifecycle) console.error(`热唤醒 / 休眠 · ${lifecycle} · 核对码尾 ${code.slice(54,62)}`);
    console.error(`打开 ${url} → CLI 授权（5 分钟内）\n${code}`);
  },undefined,lifecycle);
  await store.write(auth);
  console.log(`已授权 ${origin} · 工作区 ${auth.workspace} · 到期 ${new Date(auth.expires).toISOString()}`);
}
module.exports={connectCompute,login,manage,vault};
