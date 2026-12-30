// Test-only Core. No PATH lookup, inherited session/socket, App or real model.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {createInterface} from 'node:readline';

const localHc=/^c:[\\/](?:[^\\/:]+[\\/])*hc\.exe$/i;
export function isolatedExecutable() {
  assert.ok(!process.argv.some(arg=>arg.startsWith('--isolated-core=')),'use --isolated-core <absolute hc.exe path>');
  const i=process.argv.indexOf('--isolated-core');
  if(i===-1) return null;
  assert.equal(process.platform,'win32');
  assert.equal(i,process.argv.lastIndexOf('--isolated-core'));
  const path=process.argv[i+1];
  assert.match(path,localHc,'--isolated-core requires an absolute local C: path to hc.exe');
  const hc=realpathSync.native(path);
  assert.match(hc,localHc);
  return hc;
}

function environment({session,dir}) {
  assert.match(session,/^orch[a-f0-9]{12}$/);
  assert.match(dir,/^c:\\/i);
  // The runner and the daemon's stripped subprocess must resolve exactly the
  // same local endpoint. Do not inherit a different account's tool search path.
  const system=process.env.SystemRoot;
  assert.match(system,/^C:\\[^:]+$/i);
  // Use the invoking account, including through the actual daemon -> node
  // allowlist. An in-process substitute here would hide a missing USERNAME.
  assert.ok(process.env.USERNAME,'missing Windows Core identity');
  const env={SystemRoot:system,WINDIR:system,SystemDrive:'C:',PATH:join(system,'System32'),
    USERNAME:process.env.USERNAME,COMSPEC:join(system,'System32','cmd.exe'),PATHEXT:'.COM;.EXE;.BAT;.CMD'};
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','TMPDIR',
    'XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','XDG_DATA_HOME','XDG_STATE_HOME']) env[key]=dir;
  env.HC_SESSION=session;
  return env;
}

const status=['server','status','--json'];
function control(core,args) {
  assert.match(core.hc,localHc);
  const lifecycle=args[0]==='server' && ['start','stop'].includes(args[1]);
  const r=spawnSync(core.hc,args,{cwd:core.dir,env:environment(core),windowsHide:true,
    encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:lifecycle?30000:6000,maxBuffer:2097152});
  if(args===status && r.status===5 && JSON.parse(r.stderr).error.kind==='unavailable') return null;
  assert.equal(r.status,0,`isolated hc control failed: ${args[0]} (${r.error?.code??r.status})`);
  return JSON.parse(r.stdout);
}

function verifiedStatus(core) {
  const current=control(core,status);
  assert.ok(current,'refusing to operate on a missing Core');
  assert.ok(core.id && current.core?.id===core.id,'refusing to operate on a different Core');
  assert.ok(core.pid>0 && current.pid===core.pid,'refusing to operate on a replaced Core');
  return current;
}

export async function withCore(hc,root,host,cwd,exercise) {
  if(hc===null) return exercise(null);
  const core={hc,host,cwd,dir:mkdtempSync(join(root,'core-')),session:'orch'+randomUUID().replaceAll('-','').slice(0,12)};
  assert.ok(control(core,status)===null,'refusing an existing Core');
  const started=control(core,['server','start','--json']);
  core.id=started.core.id;core.pid=started.pid;
  assert.ok(typeof core.id==='string' && core.id && Number.isSafeInteger(core.pid) && core.pid>0);
  // Never assume ownership of a nonempty server, even if it appeared between
  // the absence probe and start. In particular, do not stop it on failure.
  assert.ok(started.live===0 && started.finished===0,'expected an empty Core');
  try {
    verifiedStatus(core);
    assert.equal(live(core).length,0);
    await exercise(core);
  } finally {
    verifiedStatus(core);
    assert.equal(control(core,['server','stop','--json']).stopped,true);
  }
}

function get(core,address) {
  assert.match(address,/^t[a-zA-Z0-9]{1,31}$/);
  const t=control(core,['get',address,'--json']);
  assert.equal(t.address,address);
  return t;
}

function live(core) {
  const {terminals}=control(core,['ls','--json']);
  assert.ok(Array.isArray(terminals) && terminals.length<=1,'unexpected isolated Core inventory');
  return terminals;
}

function run(core,args) {
  const tab=args[11]?.split('=')[1],tag=args[13]?.split('=')[1];
  assert.match(tab,/^tb[a-f0-9]{32}$/);
  assert.match(tag,/^[a-f0-9]{64}$/);
  assert.match(args[18],/^[1-9]\d{0,9}$/);
  assert.ok(Number(args[18])<=0xffffffff);
  assert.match(args[19],/^[a-f0-9]{32}$/);
  // Forward only the digest-pinned cache entry, never an arbitrary run payload.
  const expected=['run','--bg','--no-parent','--no-notify','--name','orch_'+tag.slice(0,24),'--cwd',core.cwd,
    '--label','herdr.space=spdemo','--label','herdr.tab='+tab,'--label','orch.owner='+tag,'--json','--',
    core.host,'--herdr-host',args[18],args[19]];
  assert.ok(args.length===expected.length && args.every((value,i)=>i===16
    ?value.replace(/^\\\\\?\\/,'').toLowerCase()===core.host.toLowerCase():value===expected[i]),'invalid managed host command');
  assert.equal(basename(core.host),createHash('sha256').update(readFileSync(core.host)).digest('hex')+'.exe');
  writeFileSync(join(core.dir,'launch.json'),JSON.stringify({tag,tab}),{flag:'wx'});
  return control(core,expected);
}

export function isolatedControl(core,args) {
  const current=verifiedStatus(core);
  if(args[0]==='server') {assert.deepEqual(args,status);return current;}
  if(args[0]==='get') {assert.deepEqual(args,['get',args[1],'--json']);return get(core,args[1]);}
  if(args[0]==='run') {
    assert.equal(live(core).length,0);
    return run(core,args);
  }
  if(args[0]==='ls' && args.length===1) {
    // Only the App layout is synthetic. Its tab comes from the real terminal.
    const tabs=live(core).map(({address})=>({id:get(core,address).labels['herdr.tab'],
      terminals:[{terminal:address,pane:'synthetic'}]}));
    return {spaces:[{id:'spdemo',machine:null,folder:core.cwd,tabs}]};
  }
  assert.deepEqual(args,['ls','--json','--all','--label',args[4]]);
  assert.match(args[4],/^orch\.owner=[a-f0-9]{64}$/);
  return control(core,args);
}

export function liveIdentity(core) {
  verifiedStatus(core);
  const terminals=live(core);
  assert.equal(terminals.length,1);
  const {address,pid,created_ms,cwd,state,keep,labels,name}=get(core,terminals[0].address);
  const {tag,tab}=JSON.parse(readFileSync(join(core.dir,'launch.json')));
  assert.ok(state==='live' && keep===false && Number.isSafeInteger(pid) && pid>0 && Number.isSafeInteger(created_ms));
  assert.equal(cwd,core.cwd);
  assert.equal(name,'orch_'+tag.slice(0,24));
  assert.equal(labels['herdr.space'],'spdemo');assert.equal(labels['herdr.tab'],tab);assert.equal(labels['orch.owner'],tag);
  return {address,pid,created_ms,tab,tag};
}

export async function observeExit(core,exe,pid) {
  // The fixture holds the original Windows process handle across release.
  const observer=spawn(exe,['--observe',String(pid)],{cwd:core.dir,env:environment(core),windowsHide:true,stdio:['ignore','pipe','inherit']});
  await once(observer,'spawn');
  const [line]=await once(createInterface({input:observer.stdout}),'line',{signal:AbortSignal.timeout(6000)});
  assert.equal(line,'watching');
  return async until=>{
    if(observer.exitCode===null) await once(observer,'exit',{signal:AbortSignal.timeout(6000)});
    assert.equal(observer.exitCode,0,'original isolated host still running');
    await until('isolated terminal exit',()=>{verifiedStatus(core);return live(core).length===0;});
  };
}
