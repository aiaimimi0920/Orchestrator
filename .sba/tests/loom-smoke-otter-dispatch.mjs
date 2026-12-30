// Submit only to an Otter. The Loom host is intentionally not enabled in this run.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {registerOtter} from './loom-smoke-otter-client.mjs';
import {observeDownloads,otterLan,verifyCaches} from './loom-smoke-otter-network.mjs';
import {dispatchProof} from './loom-smoke-otter-tasks.mjs';
import {peerOptions,physicalPeer} from './loom-smoke-otter-peer.mjs';
import {nativeLan,probeNativeLan} from './loom-smoke-otter-lan.mjs';
import {exerciseDesktop} from './loom-smoke-otter-desktop.mjs';

const uplink='/v1/orch-uplink/';
async function loopback({home,call,otterTestExe,children,devices,rustc,packages},lan) {
  const receiver=await registerOtter(1,{home,post:call,otterTestExe,children,
    origin:lan.origin,ca:lan.ca,publisher:packages.env.LOOM_ORCH_PACKAGE_KEY});
  devices.push(receiver);
  const cwd=join(receiver.projects,'build'),file=join(cwd,'proof.obj');
  return {
    ...receiver,executor:'otter-test-1',rustc,mode:'same-machine-test-identity',
    stage:source=>writeFileSync(join(cwd,'proof.rs'),source,{flag:'wx'}),
    inspect() {
      if(!existsSync(file)) return null;
      const bytes=readFileSync(file);
      return {size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
    },
    verify(cache,digest){return verifyCaches(cache,[receiver],digest,'1.0.0');},
  };
}

export async function singleDispatch(context) {
  const {api,call,local,until,status,targets,change,packages,home,daemon,cache}=context;
  const peer=peerOptions(process.argv.slice(2));
  const destination=mkdtempSync(join(dirname(home),'dispatch-'));
  const downloads=observeDownloads(packages,cache);
  const lan=peer?.lan?await nativeLan(daemon,peer.lan):await otterLan(home,daemon.origin,!!peer);
  let device,shared=false,failure;
  try {
    if(peer?.lan) {
      await probeNativeLan(lan);
      console.log('PASS local Loom native TLS listener, pinned identity and management denial');
    }
    // The Loom WebSocket itself has a control-only NodeProfile, not a build workspace.
    // The initial TLS proof can outlive workerd's idle HTTP connection. Only
    // retry this read, never admission, approval or submission.
    const controls=(await api('nodes').catch(error=>{
      if(error.cause?.code!=='ECONNRESET') throw error;
      return api('nodes');
    })).filter(n=>n.online);
    assert.ok(controls.length===1 && controls[0].tags.includes('loom') && controls[0].workspaces.length===0 &&
      controls[0].node_id!==local.node_id,'expected only the Loom uplink before admission');
    device=peer?await physicalPeer(peer,context,lan):await loopback(context,lan);
    const {deviceId,executor,mode}=device;
    await until('active Otter lease',async()=> (await status()).some(d=>d.hostId===deviceId && d.online && !d.enabled));
    assert.equal(packages.requests,0);
    await change('enable',[device]);shared=true;
    const catalog=await targets();
    const node=catalog.find(d=>d.host_id===deviceId)?.node_id;
    assert.ok(node && node!==local.node_id && catalog.length===2,'unexpected managed target');
    await device.start();
    const digest=packages.initialDigest,controlId=controls[0].node_id;
    let size;
    async function connect(cached) {
      await until('only selected Otter online',async()=>{
        const current=(await status()).find(d=>d.hostId===deviceId);
        assert.ok(current?.enabled && current.status!=='failed','Otter executor failure: '+current?.code);
        if(!current.online || current.status!=='connected' || current.version!=='1.0.0' || current.herdr) return false;
        const online=(await api('nodes')).filter(n=>n.online && n.node_id!==controlId);
        assert.ok(online.every(n=>n.node_id===node),'another executor is online');
        return online.length===1 && online[0].metrics.max_concurrency===1 &&
          ['loom-managed-v1','loom-otter-v1','loom-output-v1'].every(tag=>online[0].tags.includes(tag));
      },120000);
      const verified=await device.verify(cache,digest);
      if(cached) assert.equal(verified,size,'package changed across restart');
      size=verified;
      downloads.verify(digest,cached?0:size,1,0);
      // Only the loopback instrument can observe exact chunk offsets. Native LAN
      // proves delivery independently via the pinned endpoint and both cache hashes.
      if(!peer?.lan) lan.verify([device],digest,size);
      console.log(cached?'PASS restored grant and cached package:':'PASS one signed package, one Otter, zero local pairings:',mode,executor);
    }
    async function submit() {
      const receipt=await dispatchProof({...device,node,api,until,destination});
      console.log('PASS pinned Otter task',receipt.taskId,receipt.sha256,destination);
      return receipt;
    }
    let proof;
    const direct={};
    if(device.step) {
      // Span the first 60s catalog lease, as when a person takes time to choose a folder.
      const grantWaitMs=peer.mode==='native-ui'?65000:0;
      const result=await exerciseDesktop(context,{device,node,controlId,connect,submit,grantWaitMs});
      proof=result.proof;
      if(peer.mode==='desktop') direct.desktop={...result.desktop,exeSha256:peer.exe,dllSha256:peer.dll};
      else direct.nativeUi={...result.desktop,testExeSha256:device.exe,privateDesktop:true,simulatedPicker:true,grantWaitMs};
    } else {
      await connect(false);
      proof=await submit();
      if(process.argv.includes('--forge-physical')) {
        assert.ok(peer?.lan && peer.mode==='paired');
        await (await import('./loom-forge.mjs')).physicalProof(context,device,node,peer);
      } else if(process.argv.includes('--forge-application')) {
        assert.ok(!peer);
        await (await import('./loom-forge.mjs')).applicationProof(context,device,node,proof);
      } else if(process.argv.includes('--forge-evaluation')) {
        assert.ok(!peer,'Forge test only supports the isolated native loopback fixture');
        const {exercise}=await import('../../../Forge/tests/orch-e2e.js');
        const {challenge}=await import('../../apps/orch-compute/authorize.mjs');
        const {client}=await import('../../apps/orch-compute/hub.js');
        const hub=context.orchOrigin+'/auth/evaluation';
        const grant=challenge(hub,[{node,workspace:'build',nodeBinary:process.execPath}]);
        assert.equal(await grant.exchange(),null);
        const offer=await context.user.call('/auth/evaluation/authorize',{method:'POST',body:{code:grant.code,scope:'evaluation'}});
        assert.equal(offer.status,200);
        const {token}=await grant.exchange(),scoped=client(hub,token);
        await assert.rejects(scoped('/v1/builds'),{status:403});
        await assert.rejects(scoped('/v1/tasks/'+proof.taskId),{status:403});
        await assert.rejects(scoped('/v1/task-submissions',{key:'a'.repeat(32),action:'submit',task:{}}),{status:403});
        await exercise({node,projects:device.projects,api:async(path,body)=>{
          await device.heartbeat();
          return scoped(path,body);
        }});
        await scoped('/logout',{});
        await assert.rejects(scoped('/v1/nodes'),{status:401});
      }
    }
    await device.stop();
    if(peer && peer.mode!=='ephemeral') Object.assign(direct,{persistedIdentity:true,localGrantRevoked:true});
    await change('disable',[device]);shared=false;
    assert.deepEqual((await targets()).map(t=>t.host_id),[local.host_id]);
    await until('executor offline',async()=>!(await api('nodes')).some(n=>n.node_id===node && n.online));
    assert.equal((await call(uplink+'disconnect',{})).status,'unregistered');
    downloads.verify(digest,0,1,process.argv.includes('--forge-physical')?1:0);
    if(!peer?.lan) lan.verify([device],digest,size,{cached:true});
    if(peer?.lan) {
      await lan.close();
      Object.assign(direct,{sshForwarding:false,lanClosed:true,
        certificateSha256:createHash('sha256').update(Buffer.from(lan.ca,'base64')).digest('hex')});
    }
    writeFileSync(join(destination,'route.json'),JSON.stringify({mode,executor,deviceId,node,taskId:proof.taskId,
      packageSha256:digest,packageSize:size,otterPairs:packages.otterPairs,localPairs:packages.pairs,
      stopped:true,unshared:true,disconnected:true,...direct},null,2)+'\n',{flag:'wx'});
  } catch(error) {
    failure=error;throw error;
  } finally {
    const errors=[];
    for(const cleanup of [()=>device?.stop(),()=>shared && change('disable',[device]),()=>lan.close()]) {
      try {await cleanup();} catch(error) {if(error!==failure) errors.push(error);}
    }
    if(errors.length) throw new AggregateError(failure?[failure,...errors]:errors,'Otter proof cleanup failed');
  }
}
