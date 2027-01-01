'use strict';
const {lstat,open,realpath,rename}=require('node:fs/promises');
const {basename,join,resolve}=require('node:path');
const {sha,check,taskId,save}=require('./io.cjs');
const {provider}=require('./lifecycle.cjs');

async function checkpoint(folder,{origin,workspace,key,digest,ref,target,background}) {
  // This is a local continuation receipt, not a reusable launcher credential.
  const record={version:1,origin,workspace,key,digest,task:ref.task,node_id:ref.node_id,
    name:target.name,sessionHash:sha(target.session)};
  if(background) {
    record.background=background;
    const staged=join(folder,'finish.pending');
    const handle=await open(staged,'wx',0o600);
    try {await handle.writeFile(JSON.stringify(record)+'\n');await handle.sync();} finally {await handle.close();}
    await rename(staged,join(folder,'finish.json'));
  } else await save(join(folder,'finish.json'),JSON.stringify(record)+'\n');
  return record;
}

async function readCheckpoint(path,{origin,workspace}={}) {
  const dir=resolve(path);
  check((await lstat(dir)).isDirectory(),'原构建目录无效');
  const folder=await realpath(dir),file=join(folder,'finish.json');
  const stat=await lstat(file);
  check(stat.isFile() && stat.nlink===1 && stat.size<=4096,'续接回执无效');
  let record;
  const handle=await open(file,'r');
  try {
    const current=await handle.stat();
    check(current.dev===stat.dev && current.ino===stat.ino && current.size===stat.size && current.nlink===1,'续接回执已变更');
    const data=Buffer.alloc(stat.size+1);
    const {bytesRead}=await handle.read(data,0,data.length,0);
    check(bytesRead===stat.size,'续接回执已变更');
    try {record=JSON.parse(data.subarray(0,bytesRead).toString('utf8'));}
    catch {throw Error('续接回执无效');}
  } finally {await handle.close();}
  const matches=(value,pattern)=>typeof value==='string' && pattern.test(value);
  let url;
  try {url=new URL(record?.origin);} catch {throw Error('续接回执无效');}
  check(record?.version===1 && url.origin===record.origin &&
    (url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1')) &&
    (origin===undefined || record.origin===origin) && (workspace===undefined || record.workspace===workspace) &&
    matches(record.workspace,/^[a-f0-9]{64}$/) &&
    matches(record.key,/^[a-f0-9]{32}$/) && record.key===basename(folder) &&
    matches(record.digest,/^[a-f0-9]{64}$/) && matches(record.sessionHash,/^[a-f0-9]{64}$/) &&
    taskId(record.task) && provider(record.node_id) && matches(record.name,/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/),
    '续接回执无效或不属于当前工作区');
  if(record.background!==undefined) {
    const b=record.background;
    check(b && matches(b.authHash,/^[a-f0-9]{64}$/) && Number.isSafeInteger(b.deadline) && b.deadline>0 &&
      b.deadline<=Date.now()+1200000,'续接授权回执无效');
  }
  return {folder,record};
}

// Persist intent before the request. If either side crashes, do not replay
// an ambiguous mutation; a subsequent invocation can still observe standby.
async function claimSleep(folder) {
  let handle;
  try {handle=await open(join(folder,'sleep-intent'),'wx',0o600);}
  catch(e) {
    if(e.code==='EEXIST') throw Error('原构建已登记休眠请求，状态未确认时不重放');
    throw e;
  }
  try {await handle.sync();} finally {await handle.close();}
}

module.exports={checkpoint,readCheckpoint,claimSleep};
