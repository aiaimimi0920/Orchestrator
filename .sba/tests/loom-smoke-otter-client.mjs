// Native fixture only. Do not give Otter any Hub credentials, package origin,
// inherited agent configuration, daemon administrator token or publisher secret.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {mkdirSync,realpathSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {peerOptions} from './loom-smoke-otter-peer.mjs';

export function otterTestExecutable(argv=process.argv.slice(2)) {
  if(peerOptions(argv)?.mode==='desktop') return null; // Never pass a product executable to libtest.
  const flag='--otter-test-exe',i=argv.indexOf(flag);
  if(argv.includes('--otter-proof')) assert.ok(i>=0,'--otter-proof requires --otter-test-exe');
  assert.ok(!argv.some(a=>a.startsWith(flag+'=')),'use --otter-test-exe <absolute test exe>');
  if(i<0) return null;
  assert.equal(i,argv.lastIndexOf(flag),'duplicate Otter fixture');
  const local=/^C:[\\/][^:\r\n]+\.exe$/i;
  assert.ok(local.test(argv[i+1]),'Otter test exe must be an absolute local C: path');
  const exe=realpathSync.native(argv[i+1]);
  assert.ok(local.test(exe) && statSync(exe).isFile(),'Otter test exe must resolve to a local C: file');
  return exe;
}

export async function registerOtter(index,{post,home,origin,ca,publisher,otterTestExe,children}) {
  const dir=join(home,'otter-'+index),profile=join(dir,'profile'),projects=join(dir,'projects');
  mkdirSync(profile,{recursive:true});mkdirSync(join(projects,'build'),{recursive:true});
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64');
  const {connection,receipt}=await post('/v1/otter/connections/request',{name:'Compute Otter '+index,publicKey:key});
  const {deviceId,id:requestId}=connection;
  await post('/v1/otter/connections/decision',{requestId,approve:true});
  const {challengeId,challenge}=await post('/v1/device-sessions/challenges',{deviceId});
  const clientNonce=randomUUID();
  const msg=['loom.device-session.v1',deviceId,challengeId,challenge,clientNonce].join('\n');
  const signature=sign(null,Buffer.from(msg),privateKey).toString('base64');
  const {token}=await post('/v1/device-sessions',{deviceId,challengeId,clientNonce,signature});
  await post('/v1/otter/connections/activate',{requestId,receipt},token);
  const report=()=>post('/v1/otter/locale-report',{receiverId:'compute-otter-'+index,
    language:'zh-Hans',revision:0,supportedLanguages:['en','zh-Hans']},token);
  const {loomId}=await report(); // LAN identity, not the account's uplink identity.
  assert.ok(loomId && deviceId && token);
  const machine=String(index).repeat(64);
  let running,lastReport=Date.now();
  return {
    dir,deviceId,profile,projects,cache:join(profile,'orch-compute'),
    async heartbeat() {
      if(!running) return;
      running.check();
      // Simulate only the receiver lease. Native Otter owns every compute poll.
      if(Date.now()-lastReport>5000) {await report();lastReport=Date.now();}
    },
    start({interrupt=false,herdrConfig=null}={}) {
      assert.ok(!running,'Otter fixture already running');
      const name=randomUUID(),file=join(dir,name+'.json'),stop=join(dir,name+'.stop');
      writeFileSync(file,JSON.stringify({profile,projects,loomId,deviceId,token,origin,machine,
        ca,publisher,stop,interrupt,herdrConfig}),{flag:'wx',mode:0o600});
      const system=process.env.SystemRoot;
      const child=spawn(otterTestExe,['--exact','loom_compute::tests::joint_real_loom','--ignored',
        '--test-threads=1','--nocapture'],{cwd:dir,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{
        SystemRoot:system,WINDIR:system,PATH:join(system,'System32'),USERNAME:process.env.USERNAME,
        COMPUTERNAME:'otter-test-'+index,USERPROFILE:dir,HOME:dir,APPDATA:dir,LOCALAPPDATA:dir,
        TMP:dir,TEMP:dir,OTTER_COMPUTE_JOINT_INPUT:file,
      }});
      children.push(child);
      // Report only a fixed Rust source location, never native stderr or panic text.
      let tail='',diagnostic='',located=false,failed=false;
      child.stdout.on('data',b=>{tail=(tail+b.toString('utf8')).slice(-1024);});
      child.stderr.on('data',b=>{
        if(located) return;
        diagnostic+=b.toString('utf8');
        const hit=/loom_compute[\\/]tests\.rs:(\d{1,6}):(\d{1,5}):/.exec(diagnostic);
        diagnostic=diagnostic.slice(-64);
        if(hit) {
          located=true;diagnostic='';
          console.error(`Otter ${index}: joint test location ${hit[1]}:${hit[2]}`);
        }
      });
      child.once('error',()=>{failed=true;});
      const closed=new Promise(resolve=>child.once('close',code=>{
        failed=true;
        resolve(code===0 && /^test result: ok\. 1 passed; 0 failed;/m.test(tail));
      }));
      running={
        check:()=>assert.ok(!failed && child.exitCode===null && !child.signalCode,`Otter ${index} exited early`),
        async end() {
          writeFileSync(stop,'stop',{flag:'wx'});
          const ok=await Promise.race([closed,delay(15000,false,{ref:false})]);
          if(!ok && child.exitCode===null && !child.signalCode) child.kill();
          assert.ok(ok,`Otter ${index}: native test failed or did not stop`);
        },
      };
    },
    async stop() {
      if(!running) return;
      const process=running;running=null;
      await process.end();
    },
    async resumeReceiver() {
      assert.ok(!running);
      assert.ok((await report()).loomId===loomId,'receiver resumed on a different Loom');
      lastReport=Date.now();
    },
    async verifyRejectedReceivers() {
      // /L only reads the C: volume GUID. Never print it or transmit it unhashed.
      const volume=execFileSync(join(process.env.SystemRoot,'System32','mountvol.exe'),['C:\\','/L'],
        {encoding:'utf8',windowsHide:true,timeout:5000}).trim().toLowerCase();
      assert.ok(/^\\\\\?\\volume\{[a-f0-9-]{36}\}\\$/.test(volume),'missing local volume identity');
      const local=createHash('sha256').update(`orch.machine.v1\0${loomId}\0${volume}`).digest('hex');
      const poll=(platform,machine)=>({protocol:'orch.otter.v1',loomId,deviceId,machine,
        platform,session:randomUUID().replaceAll('-',''),seq:0,status:'preparing',herdr:false});
      const path='/v1/otter/orch-compute';
      const duplicate=await post(path,poll('windows-x86_64',local),token,409);
      assert.equal(duplicate.error?.code,'orch_otter_machine_conflict');
      const unsupported=await post(path,poll('linux-aarch64',machine),token);
      assert.equal(unsupported.enabled,false);
      assert.ok(!unsupported.grantId && !unsupported.manifest && !unsupported.chunk && !unsupported.frame);
    },
    async verifyRevoked() {
      assert.ok(!running);
      const result=await post('/v1/otter/orch-compute',{protocol:'orch.otter.v1',loomId,deviceId,machine,
        platform:'windows-x86_64',session:randomUUID().replaceAll('-',''),seq:0,status:'preparing',herdr:false},token);
      assert.equal(result.enabled,false,'revoked device still has a compute grant');
      assert.ok(!result.grantId && !result.frame && !result.chunk);
    },
  };
}
