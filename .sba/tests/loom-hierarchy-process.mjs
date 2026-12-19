// Opt-in compatibility test, not a Loom publisher. Never discover a running daemon.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {dirname,join,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

export async function withIsolatedLoom(check) {
  const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
  const base=join(root,'target','loom-source-smoke');
  mkdirSync(base,{recursive:true});
  assert.ok(realpathSync(base).startsWith(root+sep));
  const dir=mkdtempSync(join(base,'run-')),exe=join(dir,'loom-daemon.exe');
  let child,closed;
  try {
    copyFileSync(join(dirname(root),'Loom','target','debug','loom-daemon.exe'),exe);
    const sha=createHash('sha256').update(readFileSync(exe)).digest('hex');
    assert.equal(sha,'dd04e9fc87fc5e0179eeb0e34a4ac5705c22bd38f423f66e981c4c761c29de29','review changed Loom binary before running');
    const token=randomBytes(32).toString('hex');
    const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,
      PATH:join(process.env.SystemRoot,'System32'),COMPUTERNAME:'orch-test-host',
      USERPROFILE:dir,HOME:dir,APPDATA:dir,LOCALAPPDATA:dir,TEMP:dir,TMP:dir,
      LOOM_DAEMON_HOST:'127.0.0.1',LOOM_DAEMON_PORT:'0',LOOM_DAEMON_TOKEN:token,
      LOOM_CONTROL_PLANE_ROOT:join(dir,'control'),LOOM_CONFIGURATION_ROOT:join(dir,'config'),
      LOOM_RUN_STORE_PATH:join(dir,'runs.sqlite3')};
    child=spawn(exe,['--manifest-dir',dir],{cwd:dir,env,stdio:'ignore',windowsHide:true});
    let failure;
    child.on('error',e=>{failure=e;});
    closed=new Promise(resolve=>child.once('close',resolve));
    const manifest=join(dir,'loom.json');
    for(let i=0;i<200&&!existsSync(manifest);i++) {
      if(failure||child.exitCode!==null) throw Error('isolated Loom failed to start');
      await delay(50);
    }
    const {pid,transport,version}=JSON.parse(readFileSync(manifest));
    assert.equal(pid,child.pid);assert.equal(transport.authToken===token,true);
    assert.match(transport.baseUrl,/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
    return await check({origin:transport.baseUrl,token,version,sha});
  } finally {
    if(child){if(child.exitCode===null) child.kill();await closed;}
    assert.ok(realpathSync(dir).startsWith(realpathSync(base)+sep));
    rmSync(dir,{recursive:true,force:true});
  }
}

export function isolatedLoomHierarchy() {
  return withIsolatedLoom(async({origin,token,version,sha})=>{
    const response=await fetch(origin+'/v1/devices/hierarchy',{redirect:'error',
      headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(6000)});
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.schemaVersion,3);assert.equal(body.model,'host_to_apps');
    assert.equal(body.hosts.length,1);assert.equal(body.hosts[0].isLocal,true);
    assert.equal(body.hosts[0].name,'orch-test-host');
    console.log(`Loom ${version} sha256=${sha}: isolated schema 3, one synthetic local host`);
    return body;
  });
}
