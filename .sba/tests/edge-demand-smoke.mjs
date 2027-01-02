import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import edge from '../../apps/orch-cli/compute/edge-demand.cjs';

export async function edgeSmoke({docker,name,provider,endpoint,assets,node_id,workspace,until,act,mode,dir,business,transport,other,restart,openTrial}) {
  // Drain the fixture node before ending its initial foreground launcher.
  // No signal or owner lifecycle calls are used after the offline baseline.
  await act('sleep');
  await until('initial launcher drained',async()=>await mode()==='standby');
  await docker('exec',name,'bash','-ec','kill -TERM "$(cat /tmp/launch.pid)"');
  await until('original launcher offline',async()=>await mode()==='offline',90000);
  await assert.rejects(edge.submit(transport,node_id),/没有有效驻留代理/);
  const home='/tmp/orch-home-0';
  const row=async()=>(await act('status')).find(r=>r.id===node_id);
  const identity=createHash('sha256').update([endpoint,workspace,node_id,assets.bootstrap,assets.node].join('\n')).digest('hex');
  const long=process.argv[4]==='--five-minute-gap' && provider==='muse_vm';
  const lease=String(Date.now()+1800000);
  {
    // Two separate supervised processes. The fixture clock, not the submitter,
    // starts the second invocation even if no business request is made.
    const poll=seconds=>docker('exec','-e','HOME='+home,'-e','HTTPS_PROXY=http://127.0.0.1:4887','-e','NO_PROXY=',
      '-e','SSL_CERT_FILE=/tmp/fixture.crt',name,'python3','-I','-B','-c',
      `import os,subprocess,sys,time;time.sleep(int(sys.argv[1]));sys.exit(subprocess.run([sys.executable,'-I','-B','/tmp/cloud-edge.py',*sys.argv[2:],'--supervisor-pid',str(os.getpid()),'--one-poll']).returncode)`,
      String(seconds),endpoint,workspace,node_id,assets.bootstrap,assets.node,lease);
    await poll(0);
    assert.equal((await row()).resident,null);
    assert.equal((await row()).scheduled,identity);
    if(process.argv[4]==='--cloud-trial') {
      const {baseline,cents}=await business.inspect(node_id,identity);
      const code=await openTrial({node_id,workspace,identity,baseline,cents,approved:true,times:[Date.now()+12000]});
      await restart();
      await poll(25);
      let result;
      await until('cloud grant alarm and offline collection',async()=>{
        const r=await transport.request('/v1/cloud-trials',{action:'status',code});
        assert.notEqual(r.state,'blocked',r.reason);
        if(r.state==='observing') {result=r.events[0];return true;}
        await delay(2500);return false;
      },150000);
      assert.equal(result.exit,0);assert.equal(result.retries,0);assert.ok(result.second>result.first && result.first>baseline);
      const {stdout}=await docker('exec',name,'cat',home+'/.orch/'+node_id+'/projects/build/build-'+result.key);
      assert.ok(stdout.includes('orch-cloud-probe:42'));
      assert.equal(createHash('sha256').update(stdout).digest('hex'),result.sha256);
      console.log('PASS cloud grant after restart, original offline artifact',result.task,result.size,result.sha256);
      return;
    }
    await Promise.all([poll(long?300:8),round('scheduled')]);
  }
  await docker('exec','-d','-e','HOME='+home,'-e','HTTPS_PROXY=http://127.0.0.1:4887','-e','NO_PROXY=',
    '-e','SSL_CERT_FILE=/tmp/fixture.crt',name,'bash','-ec',
    'exec python3 -I -B /tmp/cloud-edge.py "$@" >/tmp/edge.log 2>&1','edge',endpoint,workspace,node_id,
    assets.bootstrap,assets.node,String(Date.now()+600000));
  await until('resident',async()=>!!(await row()).resident,20000).catch(async e=>{
    const log=(await docker('exec',name,'cat','/tmp/edge.log')).stdout.toString();
    console.error(log.match(/Orch: [a-zA-Z :;().-]+/g));throw e;
  });
  await round('resident');
  async function round(route) {
  const prolonged=long && route==='scheduled',started=Date.now();
  let j,output,businessKey;
  if(route==='scheduled' || provider==='muse_vm') {
    const r=await row(),n=(await transport.request('/v1/nodes')).find(n=>n.node_id===node_id);
    const files=[['main.rs',readFileSync(new URL('../../apps/orch-cli/compute/probe/main.rs',import.meta.url)).toString('base64')]];
    const key=randomBytes(16).toString('hex'),digest=createHash('sha256').update(JSON.stringify(files)).digest('hex');
    const request={approved:true,key,route,node_id,baseline:n.last_heartbeat_ms,cents:r.cents,identity:r[route],
      deadline:Date.now()+(prolonged?660000:route==='scheduled'?360000:230000),files,digest};
    await assert.rejects(transport.request('/v1/cloud-builds',{...request,command:'sh'}),/403/);
    await assert.rejects(transport.request('/v1/cloud-builds',{...request,digest:'0'.repeat(64)}),/400/);
    await assert.rejects(business.submit({...request,identity:'0'.repeat(64)}),/original device unavailable/);
    j=await business.submit({...request,identity});
    const lookup=await business.lookup(key,node_id);
    assert.equal(lookup.task,j.task);
    output='build-'+key;
    businessKey=key;
  } else {
    const plan=await edge.submit(transport,node_id);
    assert.equal(plan.bytes,51);
    j=await edge.submit(transport,node_id,undefined,plan.approval);
    output=plan.task.payload.args.at(-1);
  }
  assert.equal(j.state,route==='scheduled'?'rendezvous':'waiting');
  await assert.rejects(edge.status(other,node_id,j.task),/403/);
  console.log('QUEUED',provider,j.task,'no client mutations after handoff');
  if((provider==='codex_cloud' && route==='resident') || prolonged) {
    await restart();
    console.log('REOPEN',provider,'workerd restarted with persisted DO');
  }
  await delay(prolonged?310000:35000);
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
  if(prolonged) {
    assert.ok(result.first_ms-started>240000);
    console.log('RENDEZVOUS',provider,'first heartbeat after',result.first_ms-started,'ms');
  }
  assert.equal(data.subarray(0,7).toString('hex'),'7f454c46020101');
  assert.equal(data.readUInt16LE(18),62);
  assert.ok(data.includes('orch-cloud-probe:42'));
  const {stdout}=await docker('exec',name,'cat',home+'/.orch/'+node_id+'/projects/build/'+output);
  assert.ok(stdout.equals(data));
  if(businessKey) {
    const collected=await business.collect(businessKey,node_id);
    assert.equal(collected.sha256,result.sha256);
    assert.ok(data.equals(collected.bytes));
  }
  const t=await transport.request('/v1/tasks/'+j.task);
  assert.equal(t.retry_count,0);
  const events=await transport.request(`/v1/tasks/${j.task}/events?after_seq=0&limit=64&tail=1`);
  assert.ok(events.length<64);
  assert.deepEqual(events.filter(e=>e.stream==='system' && e.message.startsWith('Started on node ')).map(e=>e.message),
    [`Started on node '${node_id}'`]);
  assert.equal((await transport.request('/v1/nodes')).find(n=>n.node_id===node_id).online,false);
  console.log('PASS',provider,route,'local workerd + Linux, new heartbeats, rustc, exit, offline ELF',result.bytes,result.sha256);
  }
}
