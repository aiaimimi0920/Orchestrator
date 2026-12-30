// SSH exchanges test bookkeeping. Native LAN runs explicitly disable forwarding;
// only the separate loopback scenario adds a reverse Device HTTPS port.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomInt} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {verifyCaches} from './loom-smoke-otter-network.mjs';
import {parseLan} from './loom-smoke-otter-lan.mjs';

// Only OpenSSH needs the operator's known_hosts and selected host alias. Capture
// these before the integration harness isolates the product's user directories.
const sshEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>
  /^(USERPROFILE|HOME|APPDATA|LOCALAPPDATA|SystemRoot|WINDIR|USERNAME|USERDOMAIN|PATH|ProgramData|SSH_AUTH_SOCK)$/i.test(name)));

export function peerOptions(argv) {
  const i=argv.indexOf('--otter-ssh');
  const flags=argv.filter(a=>a.startsWith('--otter-'));
  assert.ok(new Set(flags).size===flags.length && flags.every(a=>[
    '--otter-proof','--otter-ssh','--otter-ephemeral','--otter-test-exe','--otter-lan','--otter-desktop','--otter-native-ui',
  ].includes(a)),'invalid or duplicate Otter proof option');
  const ephemeral=argv.includes('--otter-ephemeral');
  const direct=argv.indexOf('--otter-lan');
  const desktop=argv.indexOf('--otter-desktop');
  const ui=argv.includes('--otter-native-ui');
  if(ui) assert.ok(direct>=0 && i>=0 && desktop<0 && !ephemeral && argv.includes('--otter-test-exe') &&
    !argv.includes('--isolated-core') && !argv.includes('--release-upgrade'),'native UI requires a dedicated LAN test peer');
  if(desktop>=0) assert.ok(direct>=0 && i>=0 && !ephemeral && !argv.includes('--otter-test-exe') &&
    !argv.includes('--isolated-core') && !argv.includes('--release-upgrade') &&
    /^[a-f0-9]{64}$/.test(argv[desktop+1]??'') && /^[a-f0-9]{64}$/.test(argv[desktop+2]??'') &&
    argv[desktop+1]!==argv[desktop+2],
  'use --otter-desktop <exe sha256> <dll sha256> only with a native LAN peer, not a libtest fixture');
  assert.ok(direct===-1 || i!==-1,'--otter-lan requires a physical peer');
  assert.ok(!ephemeral || i!==-1,'--otter-ephemeral requires an explicit physical peer');
  if(i===-1) return null;
  const [alias,computer,installation,run]=argv.slice(i+1,i+5);
  assert.ok(argv.includes('--otter-proof') && i===argv.lastIndexOf('--otter-ssh') &&
    /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}$/.test(alias??'') && /^[A-Z0-9][A-Z0-9-]{0,62}$/.test(computer??'') &&
    /^[a-f0-9]{32}$/.test(installation??'') && /^[a-f0-9]{32}$/.test(run??'') && installation!==run,
  'use --otter-proof --otter-ssh <SSH alias> <COMPUTERNAME> <installation id> <run id>');
  const options={alias,computer,installation,run,mode:ui?'native-ui':ephemeral?'ephemeral':'paired'};
  if(desktop>=0) Object.assign(options,{mode:'desktop',exe:argv[desktop+1],dll:argv[desktop+2]});
  if(direct!==-1) options.lan=parseLan(argv[direct+1],argv[direct+2]);
  return options;
}

async function hash(path) {
  const h=createHash('sha256');
  for await(const bytes of createReadStream(path)) h.update(bytes);
  return h.digest('hex');
}

export function peerCommand({alias,installation,run,lan},origin) {
  const path='C:/Users/Public/nas_home/AI/GameEditor/linshi/orch-pair-'+installation+'/peer.py';
  const options=[
    '-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=7',
    '-o','ExitOnForwardFailure=yes','-o','ForwardAgent=no','-o','ForwardX11=no',
  ];
  const command=[alias,'python.exe','-I','-B','-u',path];
  if(lan) {
    const {host,port}=parseLan(lan.host,String(lan.port));
    assert.equal(origin,`https://${host}:${port}`,'Loom changed its native LAN address');
    return [...options,'-o','ClearAllForwardings=yes',...command,'direct',run,String(port),host];
  }
  const port=randomInt(49152,65536),local=new URL(origin);
  assert.ok(local.protocol==='https:' && local.hostname==='127.0.0.1' && local.port);
  return [...options,'-R',`127.0.0.1:${port}:127.0.0.1:${local.port}`,...command,'exchange',run,String(port)];
}

function channel(options,lan,children) {
  const ssh=spawn(join(process.env.SystemRoot,'System32','OpenSSH','ssh.exe'),peerCommand(options,lan.origin),{
    windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...sshEnv,TMP:process.env.TMP,TEMP:process.env.TEMP},
  });
  children.push(ssh);
  const closed=new Promise(resolve=>ssh.once('close',resolve));
  const lines=createInterface({input:ssh.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  ssh.on('error',()=>ssh.stdout.destroy());
  ssh.stdin.on('error',()=>ssh.stdout.destroy());
  let ended=false;
  async function request(data) {
    assert.ok(!ended,'peer disconnected');
    const op=data?.op??(data?'bootstrap':'preflight');
    let timer,result;
    try {
      if(data) ssh.stdin.write(JSON.stringify(data)+'\n');
      const line=await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error(`timeout: peer ${op}`)),40000);
      })]);
      if(line.done || line.value.length>4096) throw Error(`peer closed: ${op}`);
      try {result=JSON.parse(line.value);} catch {throw Error(`invalid peer response: ${op}`);}
    } catch(error) {
      ended=true;ssh.stdin.end();throw error;
    } finally {clearTimeout(timer);}
    // A reported failure is still a valid reply. Keep the channel open for stop.
    if(result?.failed) throw Error('receiver stopped: '+reason(result.failed));
    return result;
  }
  async function close() {
    ended=true;ssh.stdin.end();
    const timer=setTimeout(()=>ssh.kill(),5000);
    try {assert.equal(await closed,0,'SSH peer did not exit cleanly');} finally {clearTimeout(timer);}
  }
  return {request,close};
}

const reason=s=>typeof s==='string' && /^[A-Za-z ]{1,80}$/.test(s)?s:'unknown error';

export async function physicalPeer(options,{otterTestExe,children,packages,call,until},lan) {
  assert.notEqual(options.computer,process.env.COMPUTERNAME?.toUpperCase(),'peer must be a different computer');
  const desktop=options.mode==='desktop';
  const exe=desktop?options.exe:await hash(otterTestExe);
  const {loomId}=await call('/v1/otter/identity');
  if(options.lan) assert.equal(loomId,lan.loomId,'native Loom identity changed');
  const {request,close}=channel(options,lan,children);
  let stopping,deviceId,started=false;
  async function shutdown() {
    try {
      if(started) {
        const report=await request({op:'stop'});
        assert.ok(report.ok===true && report.code===0,'Otter shutdown: '+reason(report.error));
        if(options.mode!=='ephemeral') assert.ok(report.deviceId===deviceId && report.persistedIdentity===true &&
          report.localGrantRevoked===true,'missing PC2 identity or local revocation receipt');
      }
    } finally {await close();}
  }
  const stop=()=>stopping??=shutdown();
  try {
    const ready=await request();
    const {executor,rustc}=ready;
    assert.equal(ready.directOrigin,options.lan?lan.origin:undefined,'unexpected transport');
    assert.ok(ready.exe===exe && ready.mode===options.mode && ready.dll===options.dll && executor===options.computer &&
      /^C:\\[^:\r\n]+\\rustc\.exe$/i.test(rustc),
      'wrong receiver, host or compiler');
    // A freshly issued certificate may not yet be valid on the second machine.
    // Wait only for the measured difference. Never change Windows time or relax TLS.
    assert.ok(Number.isSafeInteger(ready.now) && Math.abs(Date.now()-ready.now)<60000,'check peer clock');
    const remaining=lan.validFrom-ready.now;
    if(remaining>0) {
      console.log('Waiting for Device certificate validity on peer (ms):',remaining);
      await delay(remaining+1000);
    }
    assert.equal(await request({ca:lan.ca,publisher:packages.env.LOOM_ORCH_PACKAGE_KEY,loomId}),true);
    if(options.lan) console.log('PASS native Loom HTTPS identity and management isolation; no SSH port forwarding');
    started=true;
    await until('PC2 Device registration',async()=>{
      deviceId=await request({op:'device'});
      return deviceId!==null;
    });
    const {requests}=await call('/v1/otter/connections');
    assert.ok(typeof deviceId==='string' && !!deviceId && requests.length===1 && requests[0].phase==='pending' &&
      requests[0].deviceId===deviceId && requests[0].name===executor,'unexpected pending Device');
    const receipt=await call('/v1/otter/connections/decision',{requestId:requests[0].id,approve:true});
    assert.ok(receipt.phase==='approved' && receipt.deviceId===deviceId,'unexpected Device approval');
    console.log('PASS native Device registration and explicit Loom approval:',executor);
    const transport=options.lan?'native-lan':'ssh-device-tls';
    return {deviceId,executor,rustc,exe,mode:`physical-peer-${transport}-${options.mode}`,start:async()=>{},stop,
      step:desktop || options.mode==='native-ui'?async phase=>{
        console.log(desktop?'PC2 tray:':'PC2 private desktop:',phase);
        await until('PC2 tray '+phase,async()=>{
          const result=await request({op:'desktop',phase});
          assert.equal(typeof result,'boolean','invalid desktop acknowledgement');
          return result;
        },phase==='grant'?610000:180000);
      }:undefined,
      async stage(source) {
        assert.equal(await request({op:'stage',source}),createHash('sha256').update(source).digest('hex'));
      },
      inspect:()=>request({op:'inspect'}),
      prepare:(key,image,files)=>request({op:'evaluator',key,image,files}),
      async verify(cache,digest) {
        const size=verifyCaches(cache,[],digest,'1.0.0');
        assert.equal(await request({op:'verify',digest}),size);
        return size;
      },
    };
  } catch(error) {
    try {await stop();} catch { /* Keep the original preflight error. */ }
    throw error;
  }
}
