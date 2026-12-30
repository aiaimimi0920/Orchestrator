import test from 'node:test';
import assert from 'node:assert/strict';
import {exerciseDesktop} from './loom-smoke-otter-desktop.mjs';
import {peerOptions} from './loom-smoke-otter-peer.mjs';
import {otterTestExecutable} from './loom-smoke-otter-client.mjs';

test('desktop requires a pinned LAN peer and both distinct image hashes, never libtest or ephemeral',()=>{
  const args=['--otter-proof','--otter-ssh','pc','CODE','a'.repeat(32),'b'.repeat(32)];
  const lan=['--otter-lan','192.168.15.20','8766'];
  const exe='1'.repeat(64),dll='2'.repeat(64),desktop=['--otter-desktop',exe,dll];
  const all=[...args,...lan,...desktop];
  const ui=[...args,...lan,'--otter-test-exe','test.exe','--otter-native-ui'];
  assert.equal(peerOptions(ui).mode,'native-ui');
  for(const invalid of [ui.filter(x=>x!=='--otter-lan'),ui.filter(x=>x!=='--otter-test-exe'),
    [...ui,'--otter-ephemeral'],[...all,'--otter-native-ui']]) assert.throws(()=>peerOptions(invalid));
  assert.deepEqual(peerOptions(all),{...peerOptions([...args,...lan]),mode:'desktop',exe,dll});
  assert.equal(otterTestExecutable(all),null);
  for(const invalid of [[...args,...desktop],[...lan,...desktop],all.slice(1),all.slice(0,-1),
    all.with(-1,exe),all.with(-2,'g'.repeat(64)),[...all,...desktop],
    ...['--isolated-core','--otter-ephemeral','--otter-test-exe','--release-upgrade'].map(x=>[...all,x])]) {
    assert.throws(()=>otterTestExecutable(invalid));
  }
});

function scenario(fault,grantWaitMs=0) {
  const events=[],deviceId='device',controlId='control',node='executor';
  let online=true,worker=false,gen=1,clock=0,phase='grant';
  const packages={requests:0,pairs:0,otterPairs:0};
  const device={deviceId,async step(action) {
    phase=action;events.push(phase);
    if(phase.startsWith('exit-')) {online=false;worker=false;}
    if(phase==='resume' || phase==='recheck') {gen++;online=true;}
    if(phase==='revoke') worker=false;
    if(phase==='grant' || phase==='resume') worker=true;
  }};
  const snapshot=()=>{
    const d={id:deviceId,isLocal:false,approval:'approved',enabled:true,keyFingerprint:'key',sessionEpoch:1,
      createdAt:1,online,locale:{active:online,receiverGeneration:'r'+gen,reportedAt:clock}};
    const row={hostId:deviceId,online,enabled:true,herdr:false,version:worker?'1.0.0':null,
      status:!online?'offline':worker?'connected':'awaiting_consent',code:null};
    const uplink={status:'connected',wsConnected:true,canExecute:true,sharedDeviceIds:[deviceId]};
    const nodes=[{node_id:controlId,online:true},{node_id:node,online:worker}];
    fault?.({phase,d,row,uplink,nodes,packages,clock});
    return {nodes,row,'/v1/devices':{devices:[d],pending:[]},'/v1/otter/connections':{requests:[]},
      '/v1/orch-uplink/status':uplink,'/v1/orch-uplink/compute-status':{status:'disabled'}};
  };
  const context={packages,call:async path=>snapshot()[path],api:async()=>snapshot().nodes,
    status:async()=>[snapshot().row],targets:async()=>[{}, {host_id:deviceId,node_id:node}],
    async until(label,probe,timeout) {
      const end=clock+timeout;
      while(clock<end) {clock+=2000;if(await probe()) return;}
      throw Error('timeout: '+label);
    }};
  const connect=async cached=>{
    assert.ok(worker && online);
    events.push(cached?'cached':'initial');
  };
  const submit=async()=>{events.push('submit');return {taskId:'task'};};
  return {events,run:()=>exerciseDesktop(context,{device,controlId,node,connect,submit,grantWaitMs},()=>clock)};
}

test('native-ui observes an ungranted receiver across the initial lease before any submission',async()=>{
  for(const fault of [s=>s.nodes[1].online=true,s=>s.d.online=false,s=>s.packages.otterPairs++]) {
    const s=scenario(state=>{if(state.clock===64000) fault(state);},65000);
    await assert.rejects(s.run());
    assert.deepEqual(s.events,[]);
  }
});

test('desktop dispatch only after a verified restart; three exits and a live ungranted observation',async()=>{
  const s=scenario();
  const {proof,desktop}=await s.run();
  assert.deepEqual(s.events,['grant','initial','exit-granted','resume','cached','submit','revoke',
    'exit-revoked','recheck','exit-final']);
  assert.equal(proof.taskId,'task');
  assert.deepEqual(desktop,{cleanExits:3,receiverGenerations:3,restored:true,revoked:true,
    noWorkerAfterRestart:true,observationMs:40000});
});

test('desktop refuses pre-consent execution, an offline control, stale sessions and identity changes',async()=>{
  for(const fault of [s=>s.nodes[1].online=true,s=>s.uplink.wsConnected=false,s=>s.packages.requests=1,
    s=>s.row.herdr=true,s=>s.d.locale.reportedAt=1,s=>s.phase==='exit-granted' && (s.d.online=true),
    s=>s.phase==='resume' && (s.d.keyFingerprint='other'),s=>s.phase==='resume' && (s.d.locale.receiverGeneration='r1')]) {
    const s=scenario(fault);
    await assert.rejects(s.run());
    assert.ok(!s.events.includes('submit'));
  }
});

test('desktop fails if execution returns, approval disappears, or revocation is masked by loss of connectivity',async()=>{
  for(const fault of [s=>s.nodes[1].online=true,s=>s.row.status='connected',s=>s.uplink.sharedDeviceIds=[],
    s=>s.d.locale.active=false,s=>s.uplink.canExecute=false,s=>s.row.enabled=false]) {
    let start;
    const s=scenario(state=>{
      if(state.phase!=='recheck') return;
      start??=state.clock;
      if(state.clock===start+30000) fault(state);
    });
    await assert.rejects(s.run());
    assert.equal(s.events.filter(e=>e==='submit').length,1);
    assert.ok(!s.events.includes('exit-final'));
  }
});
