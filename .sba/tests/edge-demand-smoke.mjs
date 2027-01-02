import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import edge from '../../apps/orch-cli/compute/edge-demand.cjs';

export async function edgeSmoke({docker,name,provider,endpoint,assets,node_id,workspace,until,act,mode,dir,transport,other,restart}) {
  // Drain the fixture node before ending its initial foreground launcher.
  // No signal or owner lifecycle calls are used after the offline baseline.
  await act('sleep');
  await until('initial launcher drained',async()=>await mode()==='standby');
  await docker('exec',name,'bash','-ec','kill -TERM "$(cat /tmp/launch.pid)"');
  await until('original launcher offline',async()=>await mode()==='offline',90000);
  await assert.rejects(edge.submit(transport,node_id),/没有有效驻留代理/);
  const home='/tmp/orch-home-0';
  await docker('exec','-d','-e','HOME='+home,'-e','HTTPS_PROXY=http://127.0.0.1:4887','-e','NO_PROXY=',
    '-e','SSL_CERT_FILE=/tmp/fixture.crt',name,'bash','-ec',
    'exec python3 -I -B /tmp/cloud-edge.py "$@" >/tmp/edge.log 2>&1','edge',endpoint,workspace,node_id,
    assets.bootstrap,assets.node,String(Date.now()+600000));
  const row=async()=>(await act('status')).find(r=>r.id===node_id);
  await until('resident',async()=>!!(await row()).resident,20000).catch(async e=>{
    const log=(await docker('exec',name,'cat','/tmp/edge.log')).stdout.toString();
    console.error(log.match(/Orch: [a-zA-Z :;().-]+/g));throw e;
  });
  if(provider==='muse_vm') await round();
  await round();
  async function round() {
  const plan=await edge.submit(transport,node_id);
  assert.equal(plan.bytes,51);
  const j=await edge.submit(transport,node_id,undefined,plan.approval);
  assert.equal(j.state,'waiting');
  await assert.rejects(edge.status(other,node_id,j.task),/403/);
  console.log('QUEUED',provider,j.task,'no client mutations after handoff');
  if(provider==='codex_cloud') {
    await restart();
    console.log('REOPEN',provider,'workerd restarted with persisted DO');
  }
  await delay(35000);
  let last;
  await until('autonomous completion',async()=>{
    const r=await edge.status(transport,node_id,j.task);
    if(r.state!==last) console.log('EDGE',provider,r.state,r.reason);
    last=r.state;
    assert.notEqual(r.state,'blocked',r.reason);
    if(last!=='succeeded') await delay(2500);
    return last==='succeeded';
  },170000);
  const file=join(dir,j.task+'.bin');
  const result=await edge.status(transport,node_id,j.task,file),data=readFileSync(file);
  assert.equal(data.subarray(0,7).toString('hex'),'7f454c46020101');
  assert.equal(data.readUInt16LE(18),62);
  assert.ok(data.includes('orch-cloud-probe:42'));
  const {stdout}=await docker('exec',name,'cat',home+'/.orch/'+node_id+'/projects/build/'+plan.task.payload.args.at(-1));
  assert.ok(stdout.equals(data));
  const t=await transport.request('/v1/tasks/'+j.task);
  assert.equal(t.retry_count,0);
  const events=await transport.request(`/v1/tasks/${j.task}/events?after_seq=0&limit=64&tail=1`);
  assert.ok(events.length<64);
  assert.deepEqual(events.filter(e=>e.stream==='system' && e.message.startsWith('Started on node ')).map(e=>e.message),
    [`Started on node '${node_id}'`]);
  assert.equal((await transport.request('/v1/nodes')).find(n=>n.node_id===node_id).online,false);
  console.log('PASS',provider,'local workerd + Linux resident, new heartbeats, rustc, exit, offline ELF',result.bytes,result.sha256);
  }
}
