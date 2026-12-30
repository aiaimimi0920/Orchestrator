// Real Loom device session and two isolated orch-node processes on loopback.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {closeSync,mkdirSync,openSync,readFileSync,writeFileSync,writeSync} from 'node:fs';
import {request} from 'node:http';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {exerciseHerdr} from './loom-smoke-herdr.mjs';

export function forwardSockets(server,port) {
  server.on('upgrade',(req,socket,head)=>{
    const up=request({hostname:'127.0.0.1',port,path:req.url,headers:req.headers});
    up.on('upgrade',(res,peer,extra)=>{
      socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(res.headers).map(([k,v])=>`${k}: ${v}\r\n`).join('')+'\r\n');
      if(head.length) peer.write(head);
      if(extra.length) socket.write(extra);
      socket.on('error',()=>peer.destroy()); peer.on('error',()=>socket.destroy());
      socket.on('close',()=>peer.destroy()); peer.on('close',()=>socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    up.on('error',()=>socket.destroy()); up.on('response',res=>{res.resume();socket.destroy();}); up.end();
  });
}

async function until(label,probe,timeout=15000) {
  const end=Date.now()+timeout;
  while(Date.now()<end) {if(await probe()) return; await delay(timeout>15000?500:150);}
  throw Error(`timeout: ${label}`);
}

async function otterSession(post) {
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64');
  const {connection,receipt}=await post('/v1/otter/connections/request',{name:'Compute Otter',publicKey:key});
  const {deviceId,id:requestId}=connection;
  await post('/v1/otter/connections/decision',{requestId,approve:true});
  const {challengeId,challenge}=await post('/v1/device-sessions/challenges',{deviceId});
  const clientNonce=randomUUID();
  const msg=['loom.device-session.v1',deviceId,challengeId,challenge,clientNonce].join('\n');
  const signature=sign(null,Buffer.from(msg),privateKey).toString('base64');
  const {token}=await post('/v1/device-sessions',{deviceId,challengeId,clientNonce,signature});
  await post('/v1/otter/connections/activate',{requestId,receipt},token);
  const report=()=>post('/v1/otter/locale-report',{receiverId:'compute-otter',language:'zh-Hans',revision:0,supportedLanguages:['en','zh-Hans']},token);
  await report();
  return {deviceId,report};
}

export async function checkCompute({daemon,user,orchOrigin,orchRoot,home,children,packages,rustc,cache,restart}) {
  const cli=async(...args)=>JSON.parse((await promisify(execFile)(join(orchRoot,'../Loom/target/debug/loom.exe'),['orch',...args],{
    cwd:home,windowsHide:true,encoding:'utf8',env:{SystemRoot:process.env.SystemRoot,LOOM_DAEMON_URL:daemon.origin,LOOM_DAEMON_TOKEN:daemon.adminToken},
  })).stdout);
  const post=async(path,body,token)=>{
    const r=await daemon.call(path,{method:'POST',body,headers:token?{Authorization:`Device ${token}`,'X-Loom-Device-Nonce':randomUUID()}:{}});
    assert.ok(r.status>=200 && r.status<300,`${path}: ${r.status} ${r.json?.code??r.json?.error?.code??''}`);
    return r.json;
  };
  const api=async(path,body)=>{
    const r=await user.call('/v1/'+path,body?{method:'POST',body}:{});
    assert.ok(r.ok,`${path}: ${r.status}`);return r.json();
  };
  const status=await cli('connect',orchOrigin);
  await until('Loom welcome',async()=> (await daemon.call('/v1/orch-uplink/status')).json.wsConnected);
  const waitCompute=async(expected,code)=>{
    let view;
    await until(`compute: ${expected}`,async()=>{
      view=await cli('compute-status');
      if(view.status==='failed') assert.equal(view.code,code,`executor failure: ${view.code}`);
      return view.status===expected;
    },expected==='connected'?50000:15000);
    return view;
  };
  assert.equal(packages.requests,0,'connect alone cannot install');
  const idle=await cli('compute-status');
  assert.equal(idle.localPlatform,'windows-x86_64');assert.equal(idle.packageConfigured,true);
  await assert.rejects(cli('prepare','../windows-x86_64'));
  packages.trust(false);
  await cli('prepare','windows-x86_64');await waitCompute('failed','orch_download_failed');
  assert.equal(packages.requests,0);assert.equal(packages.pairs,0);
  packages.trust(true);
  for(const [mode,code] of [['redirect','orch_download_failed'],['bad-signature','orch_package_signature_invalid'],['wrong-platform','orch_package_invalid'],['bad-bytes','orch_package_digest_invalid']]) {
    packages.mode=mode;
    await cli('prepare','windows-x86_64');
    await waitCompute('failed',code);
    if(mode!=='bad-bytes') assert.equal(packages.transfers,0);
    assert.equal(packages.pairs,0);
    assert.equal(packages.unexpected,0);
  }
  console.log('PASS Loom HTTPS refuses untrusted TLS, redirects, wrong platform, signature and digest before pairing');
  packages.mode='normal';let transfers;
  assert.equal((await cli('status')).wsConnected,true);
  const initial=(await api('builds')).loom_targets;
  assert.deepEqual(initial.map(t=>t.host_id),['device-000-local']);
  const submit=(node_id)=>api('tasks',{title:'Loom compute',project_id:'build',pinned_node_id:node_id,
    requires_approval:false,payload:{kind:'build_test',command:process.execPath,args:['-e',
      `require('fs').writeFileSync('result.txt',String(6*7))`],env:{}}});
  async function verifyTask(node_id,task) {
    assert.equal(task.state,'awaiting_approval');
    const path=`tasks/${task.task_id}`;
    assert.equal((await api(path+'/approve',{approved:true})).assigned_node_id,node_id);
    await until('build',async()=>{const t=await api(path);assert.notEqual(t.state,'failed',t.result?.summary);return t.state==='succeeded';});
  }
  async function exercise(t) {
    assert.equal(t.available,true);
    const {node_id}=t;
    const dir=join(home,node_id),projects=join(dir,'projects');
    mkdirSync(join(projects,'build'),{recursive:true});
    let node;
    if(t.host_id==='device-000-local') {
      const unsafe=join(projects,'build','untrusted.toml');
      writeFileSync(unsafe,'[spaces]\n');
      await assert.rejects(cli('enable',projects,'--herdr-config',unsafe));
      assert.equal(packages.pairs,0);
      await cli('enable',projects);
      const connected=await waitCompute('connected');
      assert.equal(connected.herdr,false);assert.equal(connected.canUpdate,true);
      assert.equal(connected.nodeId,node_id);assert.equal(connected.cacheHit,false);
      transfers=packages.transfers;
      assert.equal(packages.pairs,1);
      await assert.rejects(cli('enable',projects));
    } else {
      const {pairing_code}=await api('builds',{action:'pair_loom',id:t.id,epoch:t.epoch});
      const control=(await api('nodes')).find(n=>n.node_id===status.loomId);
      const wrong={...control,node_id:targets.find(other=>other!==t).node_id,workspaces:[{project_id:'build',root_path:'wrong',is_primary_worktree:true,lan_git_url:null}]};
      const r=await fetch(`${orchOrigin}/w/${status.workspace}/v1/pairing/complete`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pairing_code,profile:wrong})});
      assert.equal(r.ok,false,'code must not pair a different device');
      node=spawn(join(orchRoot,'target/debug/orch-node.exe'),['--hub',`${orchOrigin}/w/${status.workspace}`,
        '--node-id',node_id,'--projects-root',projects,'--scratch-dir',join(dir,'scratch'),'--state-file',join(dir,'node.json'),'--pair-code','-'],
        {cwd:dir,windowsHide:true,stdio:['pipe','ignore','ignore']});
      children.push(node);node.stdin.end(pairing_code+'\n');
    }
    await until('compute heartbeat',async()=>{
      if(node) assert.equal(node.exitCode,null,'orch-node exited');
      return (await api('nodes')).some(n=>n.node_id===node_id && n.online && n.metrics.max_concurrency===1);
    });
    await verifyTask(node_id,await submit(node_id));
    assert.equal(readFileSync(join(projects,'build','result.txt'),'utf8'),'42');
    if(!node) {
      writeFileSync(join(projects,'build','example.rs'),'pub fn compute() -> u32 { 6 * 7 }\n');
      const compile=await api('tasks',{title:'Loom rustc',project_id:'build',pinned_node_id:node_id,
        required_tags:['loom-output-v1'],requires_approval:true,payload:{kind:'build_test',command:rustc,args:['--crate-type=lib','--emit=obj','example.rs','-o','example.obj'],env:{}}});
      await verifyTask(node_id,compile);
      const file=readFileSync(join(projects,'build','example.obj'));
      assert.equal(file.readUInt16LE(0),0x8664);
      const read={action:'read',node_id,task:compile.task_id};
      const meta=await api('loom-outputs',read);
      assert.equal(meta.hash,createHash('sha256').update(file).digest('hex'));
      assert.equal(meta.name,'example.obj');assert.equal(meta.parts,1);
      assert.deepEqual(Buffer.from((await api('loom-outputs',{...read,idx:0})).data,'base64'),file);
      const repeat=await api('tasks',{title:'existing output',project_id:'build',pinned_node_id:node_id,
        required_tags:['loom-output-v1'],requires_approval:true,payload:compile.req.payload});
      const repeatPath='tasks/'+repeat.task_id;
      await api(repeatPath+'/approve',{approved:true});
      await until('refuse existing output',async()=> (await api(repeatPath)).state==='failed');
      assert.deepEqual(readFileSync(join(projects,'build','example.obj')),file);
      await assert.rejects(api('loom-outputs',{...read,task:repeat.task_id}),/410/);
      console.log('PASS managed Loom host: approved rustc x86_64 COFF object returned byte-for-byte');
      const bundle=await api('tasks',{title:'bundle',project_id:'build',pinned_node_id:node_id,required_tags:['loom-bundle-v1'],
        payload:{kind:'build_test',command:process.execPath,args:['-e',`const fs=require('fs');fs.mkdirSync('orch-out/bin',{recursive:true});fs.copyFileSync('example.obj','orch-out/bin/example.obj');fs.writeFileSync('orch-out/data',Buffer.alloc(17*1024*1024,42))`],env:{}}});
      await verifyTask(node_id,bundle);
      const lookup={...read,task:bundle.task_id},info=await api('loom-outputs',lookup),pieces=[];
      assert.equal(info.name,'orch-out.zip');assert.ok(info.size>17*1024*1024);
      for(let idx=0;idx<info.parts;idx++) pieces.push(Buffer.from((await api('loom-outputs',{...lookup,idx})).data,'base64'));
      const zip=Buffer.concat(pieces);
      assert.equal(zip.length,info.size);assert.equal(createHash('sha256').update(zip).digest('hex'),info.hash);
      assert.equal(zip.readUInt32LE(0),0x04034b50);assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
      assert.equal(zip.readUInt16LE(zip.length-12),2);assert.ok(zip.includes(Buffer.from('bin/example.obj')));assert.ok(zip.includes(file));
      console.log('PASS approved 17 MiB ZIP returned in '+info.parts+' verified chunks');
      const update=async(mode,expected,version)=>{
        packages.mode=mode;
        await cli('update');
        await until(`upgrade: ${expected}`,async()=>{
          const v=await cli('compute-status');
          assert.notEqual(v.status,'failed',v.code);assert.notEqual(v.updateStatus,'failed',v.updateError);
          return v.updateStatus===expected && v.status==='connected' && v.version===version;
        },30000);
      };
      await update('unhealthy','restored','1.0.0');
      await packages.publishUpgrade();
      transfers=packages.transfers;
      const long=await api('tasks',{title:'hold',project_id:'build',pinned_node_id:node_id,
        requires_approval:true,payload:{kind:'build_test',command:process.execPath,args:['-e','setTimeout(()=>{},5000)'],env:{}}});
      const path='tasks/'+long.task_id;
      await api(path+'/approve',{approved:true});
      await until('running',async()=> (await api(path)).state==='running');
      await update('upgrade','busy','1.0.0');
      await until('not interrupted',async()=> (await api(path)).state==='succeeded');
      await update('upgrade','current','1.1.0');
      if(packages.digest!==packages.initialDigest) {
        assert.ok(packages.transfers>transfers,'new signed executable must be downloaded');
        transfers=packages.transfers;
        console.log('PASS HTTPS upgrade installs a distinct release executable');
      }
      await verifyTask(node_id,await submit(node_id));
      assert.equal(packages.pairs,1);
      console.log('PASS managed upgrade: pre-Welcome rollback, busy fence, idle switch and post-upgrade dispatch');
    }
  }
  // Do not leave the short-lived secondary fixture idle during the local
  // compile, artifact transfer and multi-version upgrade exercise.
  await exercise(initial[0]);
  const {deviceId,report}=await otterSession(post);
  assert.ok((await cli('devices')).some(h=>h.hostId===deviceId && h.otterConnected && !h.address));
  assert.deepEqual((await api('builds')).loom_targets.map(t=>t.host_id),['device-000-local']);
  await cli('share',deviceId);
  const targets=(await api('builds')).loom_targets;
  assert.deepEqual(new Set(targets.map(t=>t.host_id)),new Set(['device-000-local',deviceId]));
  assert.equal(new Set(targets.map(t=>t.node_id)).size,2);
  assert.equal(targets.find(t=>t.host_id==='device-000-local').node_id,initial[0].node_id);
  const child=targets.find(t=>t.host_id===deviceId);
  await exercise(child);
  await report();
  const pending=await submit(child.node_id);
  await cli('unshare-all');
  const path=`tasks/${pending.task_id}`;
  await user.call(`/v1/${path}/approve`,{method:'POST',body:{approved:true}});
  assert.equal((await api(path)).state,'failed');
  await assert.rejects(submit(child.node_id),/tasks: 422/);
  assert.equal((await api('nodes')).find(n=>n.node_id===child.node_id).metrics.max_concurrency,0);
  const enrollment=async()=> (await api('looms')).looms.find(l=>l.loomId===status.loomId).lastEnrolledAt;
  const before=await enrollment();
  const revision=(await api('builds')).loom_targets[0].catalog_revision;
  await until('catalog refresh',async()=> (await api('builds')).loom_targets[0]?.catalog_revision>revision,30000);
  assert.ok(await enrollment()>before,'fresh signed catalog must renew the verified direct enrollment');
  const local=targets.find(t=>t.host_id==='device-000-local');
  await cli('disable');await waitCompute('disabled');
  await until('managed node offline',async()=>!(await api('nodes')).some(n=>n.node_id===local.node_id && n.online));
  packages.mode='rollback';await cli('prepare','windows-x86_64');
  await waitCompute('failed','orch_package_rollback');
  packages.mode='upgrade';await cli('prepare','windows-x86_64');
  assert.equal((await waitCompute('prepared')).cacheHit,true);
  await cli('enable',join(home,local.node_id,'projects'));
  assert.equal((await waitCompute('connected')).cacheHit,true);assert.equal(packages.pairs,1,'reuse scoped credentials');
  const requests=packages.requests;
  daemon=await restart(daemon);
  await waitCompute('connected');assert.equal(packages.requests,requests,'restart verifies the pinned package offline');
  assert.equal(packages.transfers,transfers,'cached executable was not downloaded again');
  await cli('disable');await waitCompute('disabled');
  const cached=join(cache,packages.digest+'.exe');
  assert.equal(createHash('sha256').update(readFileSync(cached)).digest('hex'),packages.digest);
  assert.equal(packages.unexpected,0);
  await exerciseHerdr({cli,api,waitCompute,until,home,node_id:local.node_id,rustc,orchRoot,host:cached});
  // Windows may still be releasing the executable image after process exit.
  // Change exactly one byte without truncating or replacing the cached file.
  const tampered=readFileSync(cached),last=tampered.length-1;
  tampered[last]^=1;
  await until('released executor image',()=>{
    let fd;
    try {
      fd=openSync(cached,'r+');
      assert.equal(writeSync(fd,tampered,last,1,last),1);
      return true;
    } catch(error) {
      if(error.code!=='EBUSY') throw error;
      return false;
    } finally {
      if(fd!==undefined) closeSync(fd);
    }
  },5000);
  assert.deepEqual(readFileSync(cached),tampered);
  await cli('enable',join(home,local.node_id,'projects'));
  await waitCompute('failed','orch_package_digest_invalid');
  daemon=await restart(daemon);
  await waitCompute('disabled');
  assert.equal((await cli('disconnect')).status,'unregistered');
  await daemon.stop();
  console.log('PASS Loom managed executor: signature, digest, downgrade, cache, approved builds, unshare, disable and daemon restart');
}
