// Opt in with --otter-test-exe <absolute native Rust test exe>. The default
// three-repo smoke keeps its original, separate direct-peer scenario.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {registerOtter} from './loom-smoke-otter-client.mjs';
import {isolatedExecutable,withCore} from './loom-isolated-core.mjs';
import {observeDownloads,otterLan,verifyCaches} from './loom-smoke-otter-network.mjs';
import {buildFixture,syntheticConfig,syntheticTurns} from './loom-smoke-otter-tasks.mjs';
export {otterTestExecutable} from './loom-smoke-otter-client.mjs';

const base='/v1/orch-uplink/';
const localId='device-000-local';

export async function checkOtter({daemon,user,orchOrigin,orchRoot,home,children,packages,rustc,cache,otterTestExe}) {
  assert.match(orchOrigin,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(packages.env.LOOM_ORCH_PACKAGE_ORIGIN,/^https:\/\/127\.0\.0\.1:\d+$/);
  const devices=[];
  async function call(path,body,token,expected) {
    const r=await daemon.call(path,body===undefined?{}:{method:'POST',body,
      headers:token?{Authorization:`Device ${token}`,'X-Loom-Device-Nonce':randomUUID()}:{} });
    if(expected) assert.equal(r.status,expected,path);
    else assert.ok(r.status>=200 && r.status<300,`${path}: ${r.status}`);
    return r.json;
  }
  async function api(path,body) {
    const response=await user.call('/v1/'+path,body===undefined?{}:{method:'POST',body});
    assert.ok(response.ok,`Hub ${path.split('/')[0]}: ${response.status}`);
    return response.json();
  }
  async function until(label,probe,timeout=30000) {
    const end=Date.now()+timeout;
    do {
      for(const d of devices) await d.heartbeat();
      if(await probe()) return;
      await delay(300);
    } while(Date.now()<end);
    throw Error('timeout: '+label);
  }
  const status=async()=> (await call(base+'otter-compute')).devices;
  const change=(action,selected=devices)=>call(base+'otter-compute',{action,deviceIds:selected.map(d=>d.deviceId)});
  const targets=async()=> (await api('builds')).loom_targets;
  const builds=buildFixture({api,until,rustc});
  const projects=join(home,'otter-local','projects');
  mkdirSync(join(projects,'build'),{recursive:true});
  await call(base+'connect',{audience:orchOrigin});
  await until('Loom welcome',async()=> (await call(base+'status')).wsConnected);
  const [local]=await targets();
  assert.equal(local.host_id,localId);
  if(process.argv.includes('--otter-proof')) {
    const {singleDispatch}=await import('./loom-smoke-otter-dispatch.mjs');
    return singleDispatch({user,orchOrigin,call,api,status,change,until,targets,devices,local,daemon,home,packages,rustc,cache,otterTestExe,children});
  }
  const downloads=observeDownloads(packages,cache);
  const lan=await otterLan(home,daemon.origin);

  async function connected(version,{herdr=false}={}) {
    await until('three managed nodes '+version,async()=>{
      const host=await call(base+'compute-status');
      assert.ok(host.status!=='failed','local executor failure');
      assert.ok(host.updateStatus!=='failed','local update failure');
      if(host.status!=='connected' || host.version!==version) return false;
      assert.equal(host.nodeId,local.node_id);
      const rows=await status();
      for(const d of devices) {
        const row=rows.find(r=>r.hostId===d.deviceId);
        assert.ok(row?.enabled);
        assert.ok(row.status!=='failed','Otter executor failure');
        assert.ok(row.status!=='restored','unexpected Otter rollback');
        if(row.status!=='connected' || row.version!==version || row.herdr!==(herdr && d===devices[1])) return false;
      }
      const nodes=await api('nodes');
      const active=id=>nodes.find(n=>n.node_id===id && n.online && n.metrics.max_concurrency===1);
      return active(local.node_id) && devices.every(d=>{
        const n=active(d.node);
        return n && ['loom-managed-v1','loom-otter-v1','loom-output-v1'].every(tag=>n.tags.includes(tag)) &&
          (!herdr || d!==devices[1] || n.tags.includes('herdr:write:v1:agent:codex:build'));
      });
    },120000);
  }
  function verify(version,digest,options) {
    const size=verifyCaches(cache,devices,digest,version);
    downloads.verify(digest,options.cached?0:size,options.otterPairs);
    lan.verify(devices,digest,size,options);
  }
  function staged(device,digest) {
    const {floor,good}=JSON.parse(readFileSync(join(device.cache,'installed.json')));
    assert.equal(floor.sha256,digest);
    assert.equal(good.sha256,packages.initialDigest,'a candidate replaced the healthy version prematurely');
  }
  try {
    for(const index of [1,2]) devices.push(await registerOtter(index,{
      post:call,home,origin:lan.origin,ca:lan.ca,publisher:packages.env.LOOM_ORCH_PACKAGE_KEY,otterTestExe,children,
    }));
    const [first,second]=devices;
    const host=join(second.cache,packages.initialDigest+'.exe');
    await withCore(isolatedExecutable(),second.dir,host,join(second.projects,'build'),
      core=>exercise(first,second,host,core));
  } finally {
    // Preserve the original failure; on the successful path both native exit
    // codes and libtest footers have already been checked by stop().
    await Promise.allSettled(devices.map(d=>d.stop()));
    await lan.close();
  }

  async function exercise(first,second,host,core) {
    assert.deepEqual((await targets()).map(t=>t.host_id),[localId]);
    await change('enable');
    const waiting=await status();
    assert.ok(devices.every(d=>waiting.some(r=>r.hostId===d.deviceId && r.enabled && r.status==='awaiting_consent')));
    assert.equal(packages.requests,0,'a grant alone must not install');
    await first.verifyRejectedReceivers();
    assert.equal((await status()).find(row=>row.hostId===first.deviceId)?.status,'unsupported');
    assert.equal(packages.requests,0,'an ineligible receiver must not fetch a package');
    console.log('PASS same-machine and unsupported receivers blocked before download');
    const catalog=await targets();
    assert.deepEqual(new Set(catalog.map(t=>t.host_id)),new Set([localId,first.deviceId,second.deviceId]));
    assert.equal(new Set(catalog.map(t=>t.node_id)).size,3);
    for(const d of devices) d.node=catalog.find(t=>t.host_id===d.deviceId).node_id;
    await call(base+'compute-enable',{projectsRoot:projects});
    first.start({interrupt:true});second.start();
    await connected('1.0.0');
    verify('1.0.0',packages.initialDigest,{interrupt:true});
    console.log('PASS one publisher download, two native HTTPS transfers and interrupted staging recovery');

    const hashes=[await builds.run({node:local.node_id,projects})];
    for(const d of devices) hashes.push(await builds.run(d));
    assert.equal(new Set(hashes).size,3);
    console.log('PASS three pinned approvals, real rustc and multipart artifact readback');

    const herdrConfig=syntheticConfig(second,{rustc,orchRoot,host,core});
    await second.stop();second.start({herdrConfig});
    await connected('1.0.0',{herdr:true});
    verify('1.0.0',packages.initialDigest,{cached:true});
    console.log('PASS native restart and scoped credential/cache reuse');

    packages.mode='unhealthy';
    await change('update',[first]);
    await until('Otter pre-Welcome rollback',async()=>{
      const row=(await status()).find(r=>r.hostId===first.deviceId);
      return row?.enabled && row.status==='restored' && row.version==='1.0.0' && row.code==='orch_node_exited' &&
        (await api('nodes')).some(n=>n.node_id===first.node && n.online && n.metrics.max_concurrency===1);
    },90000);
    staged(first,packages.unhealthyDigest);
    await builds.run(first);
    downloads.verify(packages.unhealthyDigest,packages.unhealthySize);
    lan.verify([first],packages.unhealthyDigest,packages.unhealthySize);
    console.log('PASS Otter pre-Welcome rollback preserves the version floor and serves approved builds');

    await packages.publishUpgrade();
    assert.notEqual(packages.digest,packages.initialDigest);
    downloads.reset(); // Exclude the independent publisher CLI check, never a native transfer.
    await syntheticTurns(second,{api,until,core,whileResident:async()=>{
      await change('update');await call(base+'compute-update',{});
      await until('Otter resident upgrade fence',async()=>{
        const rows=await status(),host=await call(base+'compute-status');
        return host.status==='connected' && host.version==='1.1.0' &&
          rows.some(r=>r.hostId===first.deviceId && r.status==='connected' && r.version==='1.1.0') &&
          rows.some(r=>r.hostId===second.deviceId && r.herdr && r.status==='busy' && r.version==='1.0.0');
      },120000);
      staged(second,packages.digest);
    }});
    await connected('1.1.0',{herdr:true});
    verify('1.1.0',packages.digest,{});
    await builds.run(first);
    console.log('PASS signed three-node upgrade: resident Herdr continuation, release, idle switch and redispatch');

    const oldNode=first.node;
    const revoked=await builds.pending(first),stale=await builds.pending(first);
    assert.notEqual(revoked.path,stale.path);
    assert.notEqual(revoked.file,stale.file);
    const noOldOutputs=()=>assert.ok(!existsSync(revoked.file) && !existsSync(stale.file),
      'a task from the previous grant produced an artifact');
    noOldOutputs();
    await first.stop();
    await until('Otter receiver lease expiry',async()=> (await status()).some(r=>
      r.hostId===first.deviceId && r.enabled && !r.online && r.status==='offline'),45000);
    await change('disable',[first]);
    await first.verifyRevoked();
    assert.ok(!(await targets()).some(t=>t.host_id===first.deviceId));
    await builds.approveStale(revoked,oldNode);
    assert.equal((await api(stale.path)).state,'awaiting_approval');
    noOldOutputs();
    await builds.run(second);
    noOldOutputs();
    downloads.verify(packages.digest,0);
    console.log('PASS offline revocation blocks pending work without losing the other Otter');

    await change('enable',[first]);
    const renewed=await targets();
    const original=catalog.find(t=>t.host_id===first.deviceId);
    const replacement=renewed.find(t=>t.host_id===first.deviceId);
    assert.equal(renewed.length,3);
    assert.equal(new Set(renewed.map(t=>t.node_id)).size,3);
    assert.ok(replacement && /^orch-loom-[a-f0-9]{64}$/.test(replacement.node_id) &&
      replacement.node_id!==oldNode && replacement.epoch!==original.epoch,'regrant reused the old executor');
    assert.ok(replacement.id===original.id && replacement.binding_version===original.binding_version &&
      replacement.enrollment_generation===original.enrollment_generation,'unexpected change of Loom identity');
    assert.ok(!renewed.some(t=>t.node_id===oldNode));
    assert.equal(renewed.find(t=>t.host_id===second.deviceId)?.node_id,second.node);
    assert.equal(renewed.find(t=>t.host_id===localId)?.node_id,local.node_id);
    first.node=replacement.node_id;
    // The grant was published while the receiver was offline. Renew its lease
    // and publish the live catalog before the native client can attempt pairing.
    await first.resumeReceiver();
    await call(base+'publish',{});
    assert.ok((await targets()).some(t=>t.host_id===first.deviceId && t.node_id===first.node && t.available));
    first.start();
    await connected('1.1.0',{herdr:true});
    assert.ok(!(await api('nodes')).some(n=>n.node_id===oldNode && n.online));
    noOldOutputs();
    await builds.approveStale(stale,oldNode);
    noOldOutputs();
    for(const d of devices) {await builds.run(d);noOldOutputs();}
    for(const prior of [revoked,stale]) assert.equal((await api(prior.path)).state,'failed');
    verify('1.1.0',packages.digest,{cached:true,otterPairs:3});
    await first.stop();await second.stop();await change('disable');
    noOldOutputs();
    console.log('PASS regrant rotates only the revoked node, reuses signed bytes and rejects the old approval');
    await call(base+'compute-disable',{});
    await until('local disable',async()=> (await call(base+'compute-status')).status==='disabled');
    assert.equal((await call(base+'disconnect',{})).status,'unregistered');
  }
}
