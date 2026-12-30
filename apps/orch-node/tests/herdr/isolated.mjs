// Manual Windows-only smoke: real local Core, Native Hub and node. App layout
// and app-server are fakes, NOT evidence of a desktop pane or real Codex task.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync,existsSync,mkdirSync,writeFileSync,mkdtempSync,readFileSync,unlinkSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { relay } from './relay.mjs';

assert.equal(process.platform,'win32');
assert.equal(process.argv[2],'--isolated-core');
const hc=process.argv[3];
assert.match(hc,/^C:\\.+\\hc\.exe$/i);
const root=mkdtempSync('C:\\Users\\Public\\nas_home\\AI\\GameEditor\\linshi\\orch-visible-');
const projects=join(root,'projects'),cwd=join(projects,'demo'),home=join(root,'private-home');
mkdirSync(cwd,{recursive:true});
mkdirSync(home);
const session='orch'+randomUUID().replaceAll('-','').slice(0,12);
const tool=join(root,'synthetic.exe');
const compiled=spawnSync('rustc.exe',['--edition','2021',join(import.meta.dirname,'fixture.rs'),'-o',tool],
  {env:{...process.env,FIXTURE_NODE:process.execPath,FIXTURE_SCRIPT:join(import.meta.dirname,'fixture.mjs')},
   windowsHide:true,stdio:'inherit',timeout:30000});
assert.equal(compiled.status,0);
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE)$/i.test(k)));
for(const k of ['TEMP','TMP','XDG_RUNTIME_DIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME',
  'XDG_STATE_HOME','APPDATA','LOCALAPPDATA','USERPROFILE','HOME']) env[k]=root;
env.HC_SESSION=session;
env.FIXTURE_SECRET='not-for-the-adapter';
env.CODEX_HOME=join(root,'daily-home');
mkdirSync(env.CODEX_HOME);
function configText(overrides={}) {
  return Object.entries({hc,app:tool,codex:tool,codex_home:home,...overrides})
    .map(([k,v])=>k+'='+JSON.stringify(v)).join('\n')+'\n[spaces]\ndemo="spdemo"\n';
}
// This second project is declared by discovery but has no approved Space.
// Use only synthetic controls, before creating the fixture or starting a Core.
const other=join(projects,'Unbound'),alias=join(projects,'uNBOUND');
mkdirSync(other);
copyFileSync(tool,join(other,'synthetic.exe'));
for (const key of ['config','hc','app','codex']) {
  const inside=key==='config';
  const file='reject-'+key+'.toml';
  const settings={hc:tool};
  if (!inside) settings[key]=join(alias,'synthetic.exe');
  writeFileSync(join(inside?other:root,file),configText(settings));
  const probe=spawnSync(resolve('target/debug/orch-node.exe'),[
    '--node-id','fixture','--projects-root',projects,'--herdr-config',join(inside?alias:root,file),
    '--state-file',join(root,'rejected-state.json')],
    {env:{...env,ORCH_ASSUME_APPS_HEALTHY:'1'},cwd:root,windowsHide:true,encoding:'utf8',timeout:10000});
  assert.equal(probe.status,1,key+' isolation');
  assert.match(probe.stderr,/Herdr config and executables must be separate from projects/);
  for (const dir of [root,other]) assert.equal(existsSync(join(dir,'premature-launch')),false);
}
console.log('PASS project-contained config and executables refused before control launch');
function control(...args) {
  const lifecycle=args[0]==='server' && ['start','stop'].includes(args[1]);
  const cmd=spawnSync(hc,[...args,'--json'],{encoding:'utf8',env,cwd:root,windowsHide:true,timeout:lifecycle?30000:10000});
  if(cmd.status===5 && args[1]==='status' && JSON.parse(cmd.stderr).error.kind==='unavailable') return null;
  assert.equal(cmd.status,0,'isolated hc control failed');
  return JSON.parse(cmd.stdout);
}
const children=[];
async function observe(phase) {
  const pid=readFileSync(join(root,phase+'.pid'),'utf8');
  assert.match(pid,/^[1-9]\d*$/);
  const child=spawn(tool,['--observe',pid],{env,cwd:root,windowsHide:true,stdio:['ignore','pipe','inherit']});
  const [line]=await once(createInterface({input:child.stdout}),'line',{signal:AbortSignal.timeout(6000)});
  assert.equal(line,'watching');
  return async()=>{
    if(child.exitCode===null) await once(child,'exit',{signal:AbortSignal.timeout(6000)});
    assert.equal(child.exitCode,0,phase+' descendant still running');
  };
}
let link;
function launch(bin,args,extra={}) {
  const child=spawn(resolve('target/debug/'+bin+'.exe'),args,{env:{...env,...extra},cwd:root,stdio:['ignore','pipe','pipe'],windowsHide:true});
  child.stderr.on('data',data=>{
    if(bin==='orch-node' && data.toString().startsWith('Error:')) console.error('fixture node configuration error:',data.toString().slice(0,180));
    const retry=bin==='orch-node' && /reconnecting in (\d+)ms/.exec(data.toString());
    if(retry) console.log('fixture reconnect delay (ms):',Number(retry[1]));
  });
  children.push(child);
  return child;
}
async function until(fn,budget=25000){
  const end=Date.now()+budget;
  do{
    assert.ok(children.every(c=>c.exitCode===null),'fixture process exited');
    const result=await fn(); if(result)return result;
    await delay(120);
  }while(Date.now()<end);
  throw Error('fixture deadline exceeded');
}
// Fast machines may finish a session in <10s and hit the production
// reconnect cap (30s + jitter). Only the reconnect checks need that budget.
const reconnected=fn=>until(fn,38000);
assert.equal(control('server','status'),null,'refusing existing server');
const initial=control('server','start');
assert.ok(initial.core.id && initial.pid && initial.live===0 && initial.finished===0);
try {
  writeFileSync(join(root,'fixture.json'), JSON.stringify({session,hc,cwd,core:initial.core.id}));
  const config=join(root,'herdr.toml');
  writeFileSync(config,configText());
  const admin=randomUUID();
  const hub=launch('orch-daemon',['--bind','127.0.0.1:0','--edition','api'],{ORCH_ADMIN_TOKEN:admin,ORCH_MASTER_SECRET:randomUUID()});
  const [line]=await once(createInterface({input:hub.stdout}),'line',{signal:AbortSignal.timeout(6000)});
  const origin=JSON.parse(line).addr;
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  async function api(route,body){
    const res=await fetch(origin+'/v1/'+route,{method:body?'POST':'GET',signal:AbortSignal.timeout(6000),
      headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    assert.ok(res.ok,'HTTP '+res.status+' on '+route);
    return res.json();
  }
  const code=await api('pairing/codes',{label:'resident-fixture',ttl_secs:180});
  link=await relay(origin);
  const node=launch('orch-node',['--hub',link.origin,'--node-id','fixture','--projects-root',projects,'--state-file',join(root,'state.json'),
    '--pair-code',code.pairing_code,'--herdr-config',config]);
  await until(async()=>(await api('nodes')).some(n=>n.online && n.tags.includes('herdr:v1:agent:codex:demo')));
  const start=async()=>{
    const rec=await api('tasks',{title:'resident test',project_id:'demo',requires_approval:true,max_retries:0,
      payload:{kind:'agent_dispatch',agent:'codex',session_mode:'herdr_interactive',prompt:'private prompt 1'}});
    assert.equal(rec.state,'awaiting_approval');
    const route='tasks/'+rec.task_id;
    await api(route+'/approve',{approved:true});
    return route;
  };
  const path=await start();
  const state=(expected,route=path)=>until(async()=>{
    const t=await api(route);
    if(t.state==='failed' && expected!=='failed') throw Error('test dispatch failed: '+t.summary);
    return t.state===expected && t;
  });
  const first=await state('awaiting_input');
  assert.match(first.session.session_id,/^hc1:[a-f0-9]{32}$/);
  assert.equal(first.session.pending_question,'approve 1?');
  const original=control('ls').terminals[0].address;
  const disconnected=link.disconnect();
  await reconnected(()=>link.reconnected(disconnected));
  assert.equal(control('ls').terminals[0].address,original);
  assert.equal(link.count(first.task_id),1);

  // Hold the exit frame *after* the node has retired the running control.
  // The Hub must still be able to close this owner without touching the first.
  link.holdReceipt();
  const racing=await start();
  const id=racing.split('/')[1];
  await until(async()=>{
    if(link.heldFor(id)) return true;
    const task=await api(racing);
    assert.notEqual(task.state,'failed',task.summary);
    return false;
  },60000);
  const inFlight=await api(racing);
  assert.equal(inFlight.state,'running');
  assert.match(inFlight.session.session_id,/^hc1:[a-f0-9]{32}$/);
  assert.notEqual(inFlight.session.session_id,first.session.session_id);
  assert.equal(control('ls').terminals.length,2);
  assert.equal((await api(racing+'/cancel',{})).cancelled,true);
  await until(()=>control('ls').terminals.length===1);
  assert.equal(control('ls').terminals[0].address,original);
  link.release();
  // An idle owner can miss the cancellation entirely. On the first fresh
  // authenticated connection the inventory must identify just that host.
  const offlineTask=await start();
  const idle=await state('awaiting_input',offlineTask);
  const before=link.goOffline();
  await until(async()=>(await api('nodes')).some(n=>n.node_id==='fixture' && !n.online));
  assert.equal((await api(offlineTask+'/cancel',{})).cancelled,true);
  assert.equal(control('ls').terminals.length,2);
  link.allowReconnect();
  await reconnected(()=>link.reconnected(before) && control('ls').terminals.length===1);
  assert.equal(control('ls').terminals[0].address,original);
  assert.equal(link.count(idle.task_id),1);
  assert.equal((await api(offlineTask)).state,'cancelled');
  const follow=n=>api(path+'/reply',{message:'private prompt '+n});
  await follow(2);
  const second=await state('awaiting_input');
  assert.equal(second.session.session_id,first.session.session_id);
  assert.equal(second.session.pending_question,'approve 2?');
  assert.equal((await api(racing)).state,'cancelled');
  // An old control frame is not authority over the newly completed turn.
  link.send({type:'cancel_task',task_id:first.task_id,created_at_ms:first.created_at_ms,session_id:first.session.session_id,
    attempt:{turn_count:0,retry_count:0}});
  await follow(3);
  await state('running');
  await api(path+'/interrupt',{});
  assert.match((await state('awaiting_input')).summary,/打断/);
  await follow(4);
  const last=await state('succeeded');
  assert.equal(last.summary,'private answer 4');
  assert.equal(last.session.session_id,first.session.session_id);
  await api(path+'/terminal',{lines:80});
  const screen=await until(async()=>(await api(path)).session.last_screen);
  assert.match(screen,/Turn ended/);
  const secretPattern=/private (?:answer|prompt)|\bapprove\b|orch_mcp_/;
  assert.doesNotMatch(screen,secretPattern);
  const live=control('ls').terminals;
  assert.equal(live.length,1);
  assert.doesNotMatch(JSON.stringify(control('get',live[0].address).argv),secretPattern);
  const raw=spawnSync(hc,['read','--lines','0',live[0].address],{encoding:'utf8',env,cwd:root,windowsHide:true,timeout:5000});
  assert.equal(raw.status,0);
  assert.doesNotMatch(raw.stdout,secretPattern);
  // Release applies only to the exact completed attempt; not an earlier
  // ticket for the same terminal, nor another task incarnation.
  const owner={task_id:first.task_id,created_at_ms:first.created_at_ms,
    session_id:first.session.session_id,attempt:{turn_count:3,retry_count:0}};
  link.send({type:'release_resident',owner:{...owner,attempt:{turn_count:2,retry_count:0}}});
  link.send({type:'release_resident',owner:{...owner,created_at_ms:owner.created_at_ms+1}});
  await follow(5);
  assert.match((await state('failed')).summary,/unrelated Herdr completion/);
  await until(()=>control('ls').terminals.length===0);
  // Keep the same Core, address, process, Space and Tab. Only the pane changes.
  const moved=await start();
  await state('awaiting_input',moved);
  const address=control('ls').terminals[0].address;
  const tab=control('get',address).labels['herdr.tab'];
  writeFileSync(join(root,'changed-pane-tab'),tab,{flag:'wx'});
  const capture=await api(moved+'/terminal',{lines:80});
  assert.equal(capture.session.last_screen,undefined);
  await until(()=>existsSync(join(root,'changed-pane-seen')));
  assert.equal(readFileSync(join(root,'changed-pane-seen'),'utf8'),address);
  assert.equal(control('get',address).labels['herdr.tab'],tab);
  assert.equal((await api(moved)).session.last_screen,undefined);
  await api(moved+'/reply',{message:'private prompt 2'});
  assert.match((await state('failed',moved)).summary,/Herdr pane changed/);
  await until(()=>control('ls').terminals.length===0);
  console.log('PASS replacement pane at the original address rejected for screen and follow-up');
  writeFileSync(join(root,'succeed-turn'),'1');
  const releasePath=await start();
  const succeeded=await state('succeeded',releasePath);
  const releaseExit=await observe('release');
  const cut=link.goOffline();
  await until(async()=>(await api('nodes')).some(n=>n.node_id==='fixture' && !n.online));
  const expected={task_id:succeeded.task_id,state:succeeded.state,created_at_ms:succeeded.created_at_ms,
    assigned_node_id:'fixture',session_id:succeeded.session.session_id,attempt:{turn_count:0,retry_count:0}};
  const requested=await api(releasePath+'/turn-action',{expected,action:{kind:'release'}});
  assert.equal(requested.target.resident_release,'requested');
  assert.equal(control('ls').terminals.length,1);
  link.loseExitAndAck();
  link.allowReconnect();
  await reconnected(()=>link.reconnected(cut)&&link.exitCounts().exits===1);
  await releaseExit();
  assert.equal((await api(releasePath)).session.resident_release,'requested');
  await until(()=>control('ls').terminals.length===0);
  const retryExit=link.disconnect();
  await reconnected(()=>link.reconnected(retryExit)&&link.exitCounts().acks===1);
  const confirmed=await api(releasePath);
  assert.equal(confirmed.session.resident_release,'host_exited');
  assert.equal(confirmed.state,'succeeded');
  assert.equal(confirmed.summary,succeeded.summary);
  const retryAck=link.disconnect();
  await reconnected(()=>link.reconnected(retryAck)&&link.exitCounts().acks===2);
  assert.deepEqual(link.exitCounts(),{exits:3,acks:2});
  assert.equal(link.count(succeeded.task_id),1);
  console.log('PASS original host exit: offline release, lost exit proof, lost Hub ACK and reconnect; success preserved');
  writeFileSync(join(root,'stall-turn'),'1');
  const interrupted=await start();
  await until(()=>existsSync(join(root,'turn-started')));
  const disconnectExit=await observe('disconnect');
  assert.equal((await api(interrupted)).state,'running');
  const generation=link.disconnect();
  const unknown=await state('failed',interrupted);
  assert.match(unknown.summary,/outcome unknown/);
  await reconnected(()=>link.reconnected(generation) && control('ls').terminals.length===0);
  await disconnectExit();
  assert.equal(link.count(unknown.task_id),1);
  assert.equal(unknown.retry_count,0);
  console.log('PASS idle reconnect, offline cancellation reconciliation, first receipt race, stale cancel, active disconnect without replay');
  writeFileSync(join(root,'bad-sandbox'),'1');
  assert.match((await state('failed',await start())).summary,/approved resident policy or project not confirmed/);
  await until(()=>control('ls').terminals.length===0);
  writeFileSync(join(root,'wrong-pane'),'1');
  assert.match((await state('failed',await start())).summary,/pane adoption unconfirmed/);
  await until(()=>control('ls').terminals.length===0);
  writeFileSync(join(root,'wrong-folder'),'1');
  for(let n=0;n<17;n++) assert.match((await state('failed',await start())).summary,/wrong or ambiguous Herdr project Space/);
  assert.equal(control('ls').terminals.length,0);
  console.log('PASS isolated Core + native Hub + node: gate, private IPC, two inbox turns, reversed start/interrupt ACKs, late tool, resume, screen, stale turn, sandbox, placement, 17 failed claims released');
  for(const name of ['wrong-folder','wrong-pane','bad-sandbox','stall-turn']) unlinkSync(join(root,name));
  writeFileSync(join(root,'crash-node'),'1',{flag:'wx'});
  const crash=await state('succeeded',await start());
  const crashExit=await observe('crash');
  assert.equal(children.at(-1),node);
  const exited=once(node,'exit',{signal:AbortSignal.timeout(6000)});
  assert.ok(node.kill());await exited;children.pop();
  await crashExit();
  await until(()=>control('ls').terminals.length===0);
  assert.equal((await api('tasks/'+crash.task_id)).state,'succeeded');
  assert.equal(link.count(crash.task_id),1);
  console.log('PASS original descendant handles signaled on release, active disconnect and abrupt node exit');
} finally {
  link?.close();
  for (const child of children.reverse()){
    if(child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
  }
  const current=control('server','status');
  assert.ok(current?.core.id===initial.core.id && current.pid===initial.pid,'isolated Core identity changed');
  assert.equal(control('server','stop').stopped,true);
  console.log('isolated Core stopped');
}
