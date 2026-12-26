'use strict';
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const {join,resolve}=require('node:path');
const {createHash}=require('node:crypto');

const sha=data=>createHash('sha256').update(data).digest('hex');
const check=(ok,why)=>{if(!ok) throw Error(why);};
const taskId=id=>typeof id==='string' && /^task_[sw][0-9a-f]{32}$/.test(id);

// Bind the credential to a canonical origin and verify the account before sending source.
async function connect(auth,signal) {
  if(auth?.token) return require('./login.cjs').connectCompute(auth,signal);
  const {origin,workspace,session}=auth;
  const u=new URL(origin);
  check(u.origin===origin && (u.protocol==='https:' || (u.protocol==='http:' && u.hostname==='127.0.0.1')) &&
    /^[0-9a-f]{64}$/.test(workspace) && /^[a-zA-Z0-9_-]{43}$/.test(session),'需要有效的工作区会话');
  const headers={Origin:origin,Cookie:`${u.protocol==='https:'?'__Host-':''}orch_session=${session}`};
  async function request(path,body) {
    check(path==='/auth/session'||path.startsWith('/v1/'),'请求路径无效');
    const timeout=AbortSignal.timeout(30000);
    const res=await fetch(origin+path,{method:body?'POST':'GET',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,
      headers:body?{...headers,'Content-Type':'application/json'}:headers,body:body?JSON.stringify(body):undefined});
    check(res.ok,`Hub HTTP ${res.status}`);
    const bytes=[];let size=0;
    for await(const b of res.body) {size+=b.length;check(size<=8*1024*1024,'Hub 响应过大');bytes.push(b);}
    try {return JSON.parse(Buffer.concat(bytes).toString());} catch {throw Error('Hub 响应格式无效');}
  }
  const account=(await request('/auth/session')).session;
  check(account?.workspace===workspace && /^[a-zA-Z0-9_-]{43}$/.test(account.guard) && account.cloudLaunch,'会话失效或工作区不匹配');
  headers['X-Orch-Session']=account.guard;
  return {origin,workspace,request,signal};
}

async function project(dir) {
  const root=resolve(dir),selection=[];
  check((await fs.lstat(root)).isDirectory(),'需要工程目录，不能是链接');
  let count=0,total=0;
  async function walk(folder,prefix,depth) {
    for(const file of await fs.readdir(folder,{withFileTypes:true})) {
      check(++count<=20000,'工程目录条目过多');
      const {name}=file,path=join(folder,name);
      if(name.startsWith('.') || ['target','node_modules'].includes(name)) continue;
      check(!file.isSymbolicLink(),'工程内包含链接');
      if(file.isDirectory()) {
        if(depth<8 && /^[a-zA-Z0-9_-]+$/.test(name)) await walk(path,prefix+name+'/',depth+1);
        continue;
      }
      if(!file.isFile() || !/^(?:Cargo\.(?:toml|lock)|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:rs|c|cpp|h|hpp))$/.test(name)) continue;
      const before=await fs.lstat(path);
      check(before.isFile() && before.nlink===1,'不分发链接文件');
      total+=before.size;
      check(selection.length<512 && total<=2**30 && (prefix+name).length<=180,'工程上限为 512 个文件、1 GiB，路径最多 180 字符');
      selection.push({name:prefix+name,path,before});
    }
  }
  await walk(root,'',0);
  check(total,'请选择含 Rust、C 或 C++ 源码的工程目录。');
  const format=total>2**27?3:2,chunk=format===3?262144:131072,blocks=new Map(),files=[];
  for(const {name,path,before} of selection.sort((a,b)=>a.name<b.name?-1:1)) {
    const parts=[],decoder=new TextDecoder('utf-8',{fatal:true});
    const verify=async f=>{
      const s=await f.stat();
      check(s.isFile() && s.dev===before.dev && s.ino===before.ino && s.size===before.size && s.nlink===1 && s.mtimeMs===before.mtimeMs,'工程文件已变更');
    };
    const open=()=>fs.open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    const f=await open();
    try {
      await verify(f);
      for(let start=0;start<before.size;start+=chunk) {
        const length=Math.min(chunk,before.size-start),data=await range(f,start,length),hash=sha(data);
        check(!data.includes(0),'工程包含二进制文件');decoder.decode(data,{stream:true});
        parts.push(hash);
        if(!blocks.has(hash)) blocks.set(hash,{length,async read(){
          const handle=await open();
          try {
            await verify(handle);
            const value=await range(handle,start,length);
            check(sha(value)===hash,'工程文件已变更');return value;
          } finally {await handle.close();}
        }});
      }
      decoder.decode();await verify(f);
    } finally {await f.close();}
    files.push([name,parts]);
  }
  const packed=JSON.stringify({format,files});
  check(packed.length<=380*1024,'工程清单过大');
  return {root,source:{format,files,blocks,total,digest:sha(packed)}};
}

async function range(file,start,length) {
  const buf=Buffer.alloc(length);
  for(let used=0;used<length;) {
    const {bytesRead}=await file.read(buf,used,length-used,start+used);
    check(bytesRead,'工程文件已变更');used+=bytesRead;
  }
  return buf;
}

async function download(control,ref,name,meta) {
  const chunk=384*1024;
  check(meta.name===name && Number.isSafeInteger(meta.size) && meta.size>0 && meta.size<=16*1024*1024 &&
    meta.parts===Math.ceil(meta.size/chunk) && /^[0-9a-f]{64}$/.test(meta.hash),'产物回执无效');
  const parts=[];
  for(let idx=0;idx<meta.parts;idx++) {
    const {data}=await control({action:'read',...ref,idx});
    check(typeof data==='string' && data.length<=524288,'产物分块无效');
    const b=Buffer.from(data,'base64');
    check(b.toString('base64')===data && b.length===Math.min(chunk,meta.size-idx*chunk),'产物分块长度不匹配');
    parts.push(b);
  }
  const data=Buffer.concat(parts);
  check(sha(data)===meta.hash,'产物校验失败');
  return data;
}
async function save(path,data) {await fs.writeFile(path,data,{flag:'wx',mode:0o600});}
module.exports={sha,check,taskId,connect,project,download,save};
