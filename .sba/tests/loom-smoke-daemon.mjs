import {randomBytes,randomUUID} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';

export function daemonFactory({loomExeSource,reserveLoopbackPort,authOrigin,harnessSecret,loomClientId,children,packages}) {
  return spawnLoomDaemon;
  async function spawnLoomDaemon(profileDir,hostName='loom-three-repo-host',{nativeLan=false}={}) {
    mkdirSync(profileDir,{recursive:true});
    // Keep a stable, program-scoped firewall identity for the explicit LAN test.
    // Its working directory, manifest, configuration and secrets are still isolated.
    const exe=nativeLan?loomExeSource:join(profileDir,'loom-daemon.exe');
    if(!nativeLan && !existsSync(exe)) copyFileSync(loomExeSource,exe);
    const daemonPort=await reserveLoopbackPort();
    const callbackOrigin=`http://127.0.0.1:${daemonPort}`;
    const adminToken=randomBytes(32).toString('hex');
    const regRes=await fetch(`${authOrigin}/__test/register-loom-callback`,{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Test-Secret':harnessSecret},
      body:JSON.stringify({callbackUrl:`${callbackOrigin}/v1/naccount/callback`}),
    });
    assert.equal(regRes.status,200);

    const manifestDir=join(profileDir,`manifest-${randomUUID()}`);
    mkdirSync(manifestDir,{recursive:true});
    const env={
      ...packages.env,
      SystemRoot:process.env.SystemRoot,
      WINDIR:process.env.SystemRoot,
      USERNAME:process.env.USERNAME,
      PATH:join(process.env.SystemRoot,'System32'),
      COMPUTERNAME:hostName,
      USERPROFILE:profileDir,
      HOME:profileDir,
      APPDATA:profileDir,
      LOCALAPPDATA:profileDir,
      TEMP:profileDir,
      TMP:profileDir,
      LOOM_DAEMON_HOST:'127.0.0.1',
      LOOM_DAEMON_PORT:String(daemonPort),
      LOOM_DAEMON_TOKEN:adminToken,
      LOOM_CONTROL_PLANE_ROOT:join(profileDir,'control'),
      LOOM_CONFIGURATION_ROOT:join(profileDir,'config'),
      LOOM_RUN_STORE_PATH:join(profileDir,'runs.sqlite3'),
      LOOM_NACCOUNT_CLIENT_ID:loomClientId,
      LOOM_TEST_NACCOUNT_ISSUER:authOrigin,
      LOOM_TEST_NACCOUNT_CALLBACK_ORIGIN:callbackOrigin,
    };
    const child=spawn(exe,['--manifest-dir',manifestDir],{cwd:profileDir,env,stdio:'ignore',windowsHide:true});
    children.push(child);
    const closed=new Promise(resolve=>child.once('close',resolve));
    const manifestPath=join(manifestDir,'loom.json');
    for(let i=0;i<200 && !existsSync(manifestPath);i++) {
      if(child.exitCode!==null) throw Error(`loom-daemon exited early with ${child.exitCode}`);
      await delay(50);
    }
    const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
    assert.equal(manifest.transport.baseUrl,callbackOrigin);

    const call=async(path,{method='GET',body,headers={}}={})=>{
      const res=await fetch(`${callbackOrigin}${path}`,{
        method,
        redirect:'manual',
        headers:{
          Authorization:`Bearer ${adminToken}`,
          ...(body!==undefined?{'Content-Type':'application/json'}:{}),
          ...headers,
        },
        body:body===undefined?undefined:JSON.stringify(body),
        signal:AbortSignal.timeout(15000),
      });
      const text=await res.text();
      let json=null;
      try {json=text?JSON.parse(text):null;} catch {}
      return {status:res.status,json,text};
    };

    const stop=async()=>{
      if(child.exitCode===null) child.kill();
      await closed;
    };

    return {origin:callbackOrigin,adminToken,call,stop};
  }

}
