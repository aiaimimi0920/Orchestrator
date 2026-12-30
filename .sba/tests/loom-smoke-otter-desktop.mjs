// The PC2 application, not SSH, persists and revokes consent. Require the same approved
// Device to reconnect with a new live receiver after each observed process exit.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

const observationMs=40000;

export async function exerciseDesktop({api,call,until,status,targets,packages},
  {device,controlId,node,connect,submit,grantWaitMs=0},now=()=>performance.now()) {
  const {deviceId,step}=device;
  let identity,generation,lastReport=0;
  const generations=new Set();

  async function sample() {
    const [{devices,pending},{requests},uplink,local,rows,nodes]=await Promise.all([
      call('/v1/devices'),call('/v1/otter/connections'),call('/v1/orch-uplink/status'),
      call('/v1/orch-uplink/compute-status'),status(),api('nodes'),
    ]);
    const remote=devices.filter(d=>!d.isLocal);
    const [d]=remote,[row]=rows;
    assert.ok(!pending.length && !requests.length && remote.length===1 && d.id===deviceId &&
      d.approval==='approved' && d.enabled && d.keyFingerprint && Number.isSafeInteger(d.sessionEpoch) && d.sessionEpoch>0 &&
      Number.isSafeInteger(d.createdAt),'unexpected Device registration');
    const key=[d.keyFingerprint,d.sessionEpoch,d.createdAt];
    identity??=key;
    assert.ok(key.every((v,i)=>v===identity[i]),'Device identity changed');
    assert.ok(rows.length===1 && row.hostId===deviceId && row.enabled===true && row.herdr===false &&
      row.status!=='failed','unexpected Otter grant or failure');
    const online=nodes.filter(n=>n.online);
    assert.ok(uplink.status==='connected' && uplink.wsConnected && uplink.canExecute && local.status==='disabled' &&
      uplink.sharedDeviceIds.length===1 && uplink.sharedDeviceIds[0]===deviceId &&
      online.some(n=>n.node_id===controlId) && online.every(n=>[controlId,node].includes(n.node_id)),
    'Loom control lost or another executor appeared');
    return {row,d,worker:online.some(n=>n.node_id===node)};
  }

  function idle({row,worker}) {
    return !worker && row.status==='awaiting_consent' && row.code===null && row.version===null;
  }

  async function live(phase) {
    const fresh=phase!=='revoke',ungranted=phase!=='resume';
    let observed,firstReport,start;
    await until('desktop receiver '+phase,async()=>{
      const s=await sample();
      const {row,d}=s;
      // After revoking, an old relay can take up to its lease to drain. It must
      // never come back during the subsequent ungranted startup.
      if(ungranted && fresh) assert.ok(!s.worker && ['offline','awaiting_consent'].includes(row.status),
        'executor without local consent');
      if(!d.online || !d.locale?.active || !row.online || (ungranted && !idle(s))) {
        assert.ok(!observed,'receiver or consent state changed during observation');
        return false;
      }
      const {receiverGeneration:id,reportedAt}=d.locale;
      assert.ok(typeof id==='string' && id && Number.isSafeInteger(reportedAt) && reportedAt>=lastReport,
        'invalid receiver heartbeat');
      if(!observed) {
        assert.ok(fresh?!generations.has(id) && reportedAt>lastReport:id===generation,'stale or replaced receiver');
        observed=id;firstReport=reportedAt;start=now();
      }
      assert.equal(id,observed,'receiver changed during observation');
      lastReport=reportedAt;
      const duration=phase==='recheck'?observationMs:phase==='grant'?grantWaitMs:0;
      return reportedAt>firstReport && now()-start>=duration;
    },75000+(phase==='grant'?grantWaitMs:0));
    generation=observed;generations.add(generation);
    const catalog=await targets();
    if(grantWaitMs) {
      const target=catalog.find(t=>t.host_id===deviceId);
      console.log('PC2 Hub: target',phase,target?.catalog_revision,target?.available,'lease ms',target?.compute_until-Date.now());
    }
    assert.ok(catalog.length===2 && catalog.some(t=>t.host_id===deviceId && t.node_id===node),
      'Otter target changed');
  }

  async function exit(phase) {
    await step(phase);
    await until('desktop offline '+phase,async()=>{
      const {d,row,worker}=await sample();
      return d.online===false && !d.locale?.active && row.online===false && row.status==='offline' && !worker;
    },60000);
  }

  await live('grant');
  assert.ok(packages.requests===0 && packages.otterPairs===0 && packages.pairs===0,'pre-consent transfer');
  await step('grant');
  await connect(false);
  await exit('exit-granted');
  await step('resume');
  await live('resume');
  await connect(true);
  const proof=await submit();
  await step('revoke');
  await live('revoke');
  await exit('exit-revoked');
  await step('recheck');
  await live('recheck');
  await exit('exit-final');
  return {proof,desktop:{cleanExits:3,receiverGenerations:generations.size,restored:true,
    revoked:true,noWorkerAfterRestart:true,observationMs}};
}
