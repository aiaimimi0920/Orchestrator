// Only for a fresh loopback preview. The failure, exit code and stderr come
// from orch-node executing a disposable project, not from sqlite inserts.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
export async function seedInbox({origin, token, directory, nodeBin}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('isolated loopback Hub required');
  const api=async(path,body)=>{
    const res=await fetch(origin+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(10000)});
    if(!res.ok) throw Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  if ((await api('/v1/tasks')).length || (await api('/v1/nodes')).length) throw Error('refusing to seed an occupied Hub');
  const projects=join(directory,'projects'), project_id='inbox-preview';
  mkdirSync(join(projects,project_id),{recursive:true});
  writeFileSync(join(projects,project_id,'check.cjs'),"console.error('配置检查未通过：缺少示例字段 region'); process.exit(2);\n");
  const {pairing_code}=await api('/v1/pairing/codes',{label:'isolated-preview',ttl_secs:180});
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(k)));
  const node=spawn(nodeBin,['--hub',origin,'--node-id','inbox-preview-node','--projects-root',projects,'--pair-code',pairing_code,
    '--state-file',join(directory,'node-state.json'),'--scratch-dir',join(directory,'scratch')],{cwd:directory,env,windowsHide:true,stdio:'ignore'});
  let ended=false; const stopped=once(node,'exit').then(()=>{ended=true;});
  async function until(fn) {
    const end=Date.now()+30000;
    do { if(ended) throw Error('preview node exited before fixture completion'); const v=await fn(); if(v)return v; await delay(200); } while(Date.now()<end);
    throw Error('preview fixture timed out');
  }
  try {
    await until(async()=>(await api('/v1/nodes')).some(n=>n.online));
    const create=(title,args,requires_approval=false)=>api('/v1/tasks',{title,project_id,requires_approval,max_retries:0,
      payload:{kind:'build_test',command:'node',args,env:{}}});
    const good=await create('检查 Node.js 版本',['--version']);
    await until(async()=>(await api(`/v1/tasks/${good.task_id}`)).state==='succeeded');
    const bad=await create('检查发布配置',['check.cjs']);
    await until(async()=>(await api(`/v1/tasks/${bad.task_id}`)).state==='failed');
    const events=await until(async()=>{const e=await api(`/v1/tasks/${bad.task_id}/events`);return e.some(r=>r.stream==='stderr'&&r.message.includes('region'))&&e;});
    const gate=await create('核对构建工具版本',['--version'],true);
    if(gate.state!=='awaiting_approval') throw Error('approval fixture was not gated');
    return {approval:gate.task_id,failed:bad.task_id,succeeded:good.task_id,events:events.length};
  } finally {
    if(!ended){node.kill();await stopped;}
    // A dev runtime restarted before processing WS close can persist a stale
    // online flag. Retire the disposable node token before exposing the Hub.
    const profile=(await api('/v1/nodes')).find(n=>n.node_id==='inbox-preview-node');
    if(profile) {
      const code=await api('/v1/pairing/codes',{label:'retire-preview-node',ttl_secs:180});
      await api('/v1/pairing/complete',{pairing_code:code.pairing_code,profile});
      if ((await api('/v1/nodes')).some(n=>n.online)) throw Error('preview node is still online');
    }
  }
}
