import assert from 'node:assert/strict';
import {challenge} from '../../apps/orch-compute/authorize.mjs';
import {applicationClient} from '../../apps/orch-compute/managed.mjs';
import {projectUnits} from '../../apps/orch-compute/controller.js';
import {readFileSync,writeFileSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {join,win32} from 'node:path';

export async function physicalProof({local,home,call,api,until},device,node,peer) {
  const {exercise}=await import('../../../Forge/tests/orch-e2e.js');
  const projects=join(home,'otter-local','projects'),files={};
  for(const f of ['engine.py','task.mjs','wire.mjs','calibrate.py'])
    files[f]=readFileSync(new URL('../../apps/orch-compute/'+f,import.meta.url),'base64');
  for(const f of ['__init__','guest','judge','sandbox','verify'])
    files['evaluator/'+f+'.py']=readFileSync(new URL('../../../Forge/evaluator/'+f+'.py',import.meta.url),'base64');
  const remote={node,async prepare(key,image){
    const exe=await device.prepare(key,image,files);
    assert.equal(exe,win32.join('C:/Users/Public/nas_home/AI/GameEditor/linshi','orch-pair-'+peer.installation,'node.exe'));
    return exe;
  }};
  const base='/v1/orch-uplink/compute-';
  await call(base+'enable',{projectsRoot:projects});
  try {
    await until('both physical evaluators',async()=>{
      const nodes=await api('nodes');
      return [local.node_id,node].every(id=>nodes.some(n=>n.node_id===id && n.online && n.tags.includes('loom-managed-v1')));
    },90000);
    await exercise({projects,node:local.node_id,remote,api:(path,body)=>api(path.slice(4),body)});
    console.log('PASS Forge scored one arena on both Loom local and physical Otter');
  } finally {await call(base+'disable',{});}
}

export async function applicationProof(context,device,node,proof) {
  const {exercise}=await import('../../../Forge/tests/orch-e2e.js');
  const {user,orchOrigin:origin}=context,hub=origin+'/auth/application';
  let scoped,project;
  const post=(path,body)=>user.call('/auth/application/'+path,{method:'POST',body});
  async function authorize(id,policies,{forge,binding,dir}) {
    project=id;
    const limit=policies[0].slots;
    if(limit>1) {
      assert.equal(device.mode,'same-machine-test-identity');
      await device.stop();
      await context.until('single-slot executor offline',async()=>!(await context.api('nodes')).some(n=>n.node_id===node && n.online));
      writeFileSync(join(device.projects,'build','compute.slots'),JSON.stringify({slots:limit,binary:process.execPath}),{flag:'wx'});
      await device.start();
      await context.until('dedicated parallel Otter',async()=>{
        await device.heartbeat();
        const current=(await context.api('nodes')).find(n=>n.node_id===node && n.online);
        if(!current?.metrics.max_concurrency) return false; // Welcome is not a capacity heartbeat.
        assert.ok(current.tags.includes(`loom-eval-v1:${limit}:${process.execPath}`));
        assert.ok(!current.tags.includes('loom-output-v1'));
        assert.equal(current.metrics.max_concurrency,limit);
        return true;
      },60000);
    }
    const grant=challenge(hub,policies,{workspace:user.account.workspace,project,limit});
    assert.equal(await grant.exchange(),null);
    assert.equal((await post('authorize',{code:grant.code,scope:'application'})).status,403);
    assert.equal((await post('authorize',{code:grant.code,scope:'application',permanent:true})).status,200);
    const {token}=await grant.exchange();
    scoped=applicationClient({hub,hubToken:token,project,application:{workspace:user.account.workspace,limit},policies});
    const {cursor}=await scoped('/watch',{});
    const watching=scoped('/watch',{cursor});
    const wake=await fetch(hub+'/notify',{method:'POST',headers:{Authorization:'Bearer '+scoped.wake},redirect:'error'});
    assert.equal(wake.status,200);
    assert.notEqual((await watching).cursor,cursor);
    console.log('PASS application wake delivered via workerd');
    const cachePath='/cache/'+'f'.repeat(64);
    assert.equal((await scoped(cachePath)).value,null);
    assert.equal((await scoped(cachePath,Buffer.from('fixture'))).stored,true);
    assert.equal((await scoped(cachePath)).value,'fixture');
    console.log('PASS project cache storage via workerd');
    if(process.env.E2E_PREFLIGHT==='1') {
      const hubTokenFile=join(dir,'test.grant'),config=join(dir,'operator.json');
      writeFileSync(hubTokenFile,token,{mode:0o600,flag:'wx'});
      writeFileSync(config,JSON.stringify({forge,binding,project,policies,hub,hubTokenFile,
        application:{workspace:user.account.workspace,limit}}),{mode:0o600,flag:'wx'});
      const windows=process.platform==='win32';
      if(windows){
        const sid=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{cwd:dir,windowsHide:true,encoding:'utf8'}).trim();
        assert.match(sid,/^S-1-5-[0-9-]+$/);
        for(const f of [config,hubTokenFile]) execFileSync('icacls.exe',[f,'/inheritance:r','/grant:r','*'+sid+':F'],{windowsHide:true,stdio:'ignore'});
      }
      const entry=fileURLToPath(new URL('../../apps/orch-compute/'+(windows?'Install-Controller.ps1':'preflight.mjs'),import.meta.url));
      const child=spawn(windows?'powershell.exe':process.execPath,windows?['-NoProfile','-NonInteractive','-File',entry,'-Config',config,'-CheckOnly']:[entry,config],
        {cwd:dir,windowsHide:true,stdio:['ignore','inherit','inherit'],timeout:180000,
          env:windows?{...process.env,PSModuleAnalysisCachePath:join(dir,'ModuleAnalysisCache'),PSModulePath:join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/Modules')}:process.env});
      const pulse=setInterval(()=>device.heartbeat().catch(()=>child.kill()),2000);
      try{assert.equal((await once(child,'exit'))[0],0);}finally{clearInterval(pulse);}
    }
    await assert.rejects(scoped('/v1/builds'),{status:403});
    await assert.rejects(scoped('/v1/tasks/'+proof.taskId),{status:403});
    await assert.rejects(scoped('/v1/task-submissions',{key:'a'.repeat(32),action:'submit',task:{}}),{status:403});
    let lastPressure;
    if(limit>1) await context.until('Otter resource headroom for concurrent dispatch',async()=>{
      const hosts=await scoped('/v1/nodes');
      const [unit]=projectUnits(policies,hosts,new Map(),new Map(),Date.now());
      const pressure=unit?.inventory.pressure || unit?.status || 'offline';
      if(pressure!==lastPressure) console.log('Otter capacity',pressure,unit?.slots,hosts[0]?.metrics);
      lastPressure=pressure;
      return unit?.status==='idle' && unit.slots===limit;
    },90000);
    return Object.assign(async(path,body)=>{await device.heartbeat();return scoped(path,body);},{project});
  }
  try { await exercise({node,projects:device.projects,authorize,origin,large:true}); }
  finally {
    if(scoped) {
      const row=(await (await post('list',{})).json()).find(r=>r.project===project);
      assert.ok(row.enabled);
      assert.equal((await post('revoke',{project,revision:row.revision})).status,200);
      await assert.rejects(scoped('/v1/nodes'),{status:401});
    }
  }
}
