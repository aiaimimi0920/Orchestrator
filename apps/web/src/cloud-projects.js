// No archive extraction, absolute paths or request replay. Digests cover canonical ASCII JSON.
async function sourceHash(bytes) {
  const sum=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(sum),b=>b.toString(16).padStart(2,'0')).join('');
}
const manifestHash=files=>sourceHash(new TextEncoder().encode(JSON.stringify(files)));
function encodeSource(data) {
  let binary='';
  for(let i=0;i<data.length;i+=8192) binary+=String.fromCharCode(...data.subarray(i,i+8192));
  return btoa(binary);
}
function sourceError(message) {
  if(typeof validation==='function') validation(message);
  throw Error(message);
}
async function sourceManifest(selection,chunked=false,extended=false) {
  const entries=[];
  let total=0;
  for(const f of selection) {
    const path=f.webkitRelativePath?.split('/').slice(1).join('/');
    if(!path || path.length>180 || /(?:^|\/)(?:target|node_modules)\//.test(path) ||
        !/^(?:[a-zA-Z0-9_-]+\/){0,8}(?:Cargo\.(?:toml|lock)|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:rs|c|cpp|h|hpp))$/.test(path)) continue;
    total+=f.size;
    if(!chunked && (entries.length>=64 || total>262144)) validation('旧启动器上限为 64 个文件、256 KiB，请升级启动器。');
    if(entries.length>=512 || total>(extended?134217728:8388608)) sourceError(`工程上限为 512 个文件、${extended?128:8} MiB。`);
    entries.push([path,f]);
  }
  if(!total) sourceError('请选择含 Rust、C 或 C++ 源码的工程目录。');
  const files=[],blocks=new Map();
  for(const [path,f] of entries.sort(([a],[b])=>a<b?-1:a>b?1:0)) {
    if(files.at(-1)?.[0]===path) sourceError('工程内有重名路径。');
    const data=new Uint8Array(await f.arrayBuffer());
    try {
      if(data.length!==f.size || new TextDecoder('utf-8',{fatal:true}).decode(data).includes('\0')) throw Error();
    } catch {sourceError(`请检查 ${path} 的 UTF-8 编码。`);}
    if(!chunked) { files.push([path,encodeSource(data)]);continue; }
    const parts=[];
    for(let i=0;i<data.length;i+=131072) {
      const block=data.subarray(i,i+131072),hash=await sourceHash(block);
      parts.push(hash);
      if(!blocks.has(hash)) blocks.set(hash,block);
    }
    files.push([path,parts]);
  }
  if(chunked) return {format:2,files,blocks,total,digest:await manifestHash({format:2,files})};
  return {files,total,digest:await manifestHash(files)};
}
async function projectCommand({files,digest}) {
  const names=files.map(([path])=>path),root='orch-src-'+digest+'/';
  if(names.includes('Cargo.toml')) {
    if(!names.includes('Cargo.lock')) sourceError('离线 Cargo 构建需要根目录中的 Cargo.lock。');
    const deps=await manifestHash(files.filter(([path])=>/(?:^|\/)Cargo\.(toml|lock)$/.test(path)));
    return ['cargo',['build','--frozen','--manifest-path',root+'Cargo.toml','--target-dir','orch-target-'+deps]];
  }
  const entry=['main.rs','src/main.rs','main.c','src/main.c','main.cpp','src/main.cpp'].find(n=>names.includes(n)) ||
    names.find(n=>/\.(rs|c|cpp)$/.test(n));
  if(!entry) sourceError('未找到编译入口。');
  const output='build-'+crypto.randomUUID();
  if(entry.endsWith('.rs')) return ['rustc',[root+entry,'-Cincremental=orch-inc-'+digest,'-o',output]];
  const sources=names.filter(n=>/\.(c|cpp)$/.test(n));
  return [sources.some(n=>n.endsWith('.cpp'))?'g++':'cc',[...sources.map(n=>root+n),'-o',output]];
}
function clearProject() {
  if(state.staged && $('task-args').value.includes('orch-src-'+state.staged.digest)) {
    $('task-cmd').value=''; $('task-args').value='';
  }
  state.staged=null; $('project-files').value=''; $('parallel-packages').value=''; text('project-result',''); show('clear-project',false);
}
async function stageProject() {
  const node_id=val('task-pinned-node'),auth=state.auth,rev=state.rev;
  if(val('parallel-packages')) validation('请使用并行工作流，或清空并行包名。');
  if(state.pendingSubmission || !(node_id.startsWith('orch-cloud-') || (!node_id && val('capacity-scope')==='cloud')) || val('task-proj')!=='build' || val('task-kind')!=='build_test')
    validation('请先核对提交状态与云端 build 设备。');
  const selection=Array.from($('project-files').files);
  let stamp=composerStamp();
  const current=()=>auth===state.auth && rev===state.rev && stamp===composerStamp() &&
    selection.length===$('project-files').files.length && selection.every((f,i)=>$('project-files').files[i]===f);
  let source=await sourceManifest(selection,true);
  if(!current()) return;
  const target=await pickCapacity(true);
  if(!target) return;
  if((node_id && target.node_id!==node_id) || !target.session) validation('请在原设备启动新版托管启动器。');
  stamp=composerStamp();
  if(target.sync!==2) source=await sourceManifest(selection);
  const {files,digest,total}=source;
  const [command,args]=await projectCommand(source);
  if(val('compute-preset')==='test') {
    if(command!=='cargo') validation('测试模板需要 Cargo 工程。');
    args[0]='test';
  }
  if(!current()) return;
  const summary=`${target.node_id} · ${files.length} 个文件（${total} B），跳过 ${selection.length-files.length} 个。仅发送非敏感源码，确认后将替换命令草稿。\n${files.map(([p])=>p).join('、')}`;
  if(!await confirmAction('确认分发工程',summary) || !current()) return;
  const receipt=await distributeProject(target,source,current);
  if(!current() || !receipt) return;
  state.staged=receipt.ref; $('task-cmd').value=command; $('task-args').value=args.join('\n'); $('project-files').value='';
  show('clear-project',true);
  text('project-result',`${receipt.state==='cached'?'命中缓存':'已分发'} · ${files.length} 个文件 · ${receipt.sent} B 已上传 · ${digest.slice(0,12)}`);
}

async function distributeProject({node_id,session},{files,digest,format,blocks,total},current,progress=s=>text('project-result',s),control=cloudControl) {
  const ref={node_id,session,digest};
  const large=total>8388608;
  let sent=0;
  if(format===2 || format===3) {
    const extra=format===3?{format}:{};
    const {missing}=await control({action:'project_missing',...ref,hashes:[...blocks.keys()],large,...extra});
    if(!current()) return;
    if(!Array.isArray(missing) || missing.some(h=>!blocks.has(h)) || new Set(missing).size!==missing.length) sourceError('工程分块清单无效。');
    for(let i=0;i<missing.length;) {
      const batch=[];
      let size=0;
      while(i<missing.length && batch.length<128 && size+blocks.get(missing[i]).length<=(format===3?262144:131072)) {
        const h=missing[i++],block=blocks.get(h);
        batch.push([h,encodeSource(typeof block.read==='function'?await block.read():block)]);size+=block.length;
      }
      if(!batch.length) sourceError('工程分块过大。');
      if(!current()) return;
      const result=await control({action:'project_put',...ref,blocks:batch,large,...extra});
      if(!current()) return;
      if(!result.ok) sourceError('未确认分块，请重新分发以续传。');
      sent+=size;progress(`上传分块 ${i}/${missing.length}`);
    }
  } else sent=total;
  progress('等待设备校验…');
  const result=await control({action:'stage',...ref,format,files,large});
  if(result.digest!==digest) sourceError('分发摘要不符。');
  const end=Date.now()+(large?1200000:180000);
  while(current() && Date.now()<end) {
    await new Promise(resolve=>setTimeout(resolve,1500));
    if(!current()) return;
    const receipt=await control({action:'project_status',...ref});
    if(!current()) return;
    if(receipt.state==='pending') continue;
    if(receipt.digest!==digest || !['ready','cached'].includes(receipt.state)) sourceError('设备校验失败，请检查快照上限和文件状态。');
    return {state:receipt.state,ref,sent};
  }
  if(current()) sourceError('未收到设备回执，未提交任务。');
}
if(typeof module!=='undefined' && module.exports) module.exports={sourceManifest,projectCommand,distributeProject};
