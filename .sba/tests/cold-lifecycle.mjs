// Test driver only. Restart the same disposable container, not a provider VM.
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {mkdtemp,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import service from '../../apps/orch-cli/compute/cold-service.cjs';

export async function restartFixture({docker,containerId,transport,provider,node_id,until,mode,auth,dir}) {
  assert.match(containerId,/^[a-f0-9]{64}$/);
  async function inspect() {
    const format='{{.Id}} {{.State.Status}} {{.State.StartedAt}}';
    const {stdout}=await docker('container','inspect','--format',format,containerId);
    const [instance,state,revision]=stdout.toString().trim().split(' ');
    assert.equal(instance,containerId);
    return {instance,state:state==='exited'?'stopped':state,revision,operation:revision,startCents:0};
  }
  const {instance,state}=await inspect();assert.equal(state,'running');
  await docker('stop','-t','1',instance);
  await until('offline with expired launcher',async()=>await mode()==='offline',75000);
  let count=0;
  const coldAdapter={origin:transport.origin,workspace:transport.workspace,provider,node_id,instance,inspect,
    async start(target,{revision,idempotencyKey}) {
      assert.equal(++count,1);
      assert.match(idempotencyKey,/^[a-f0-9]{64}$/);
      assert.equal(target.instance,instance);
      const before=await inspect();
      assert.equal(before.instance,instance);
      assert.equal(before.state,'stopped');
      assert.equal(before.revision,revision);
      await docker('start',instance);
      const after=await inspect();
      if(after.state!=='running') {
        const {stderr}=await docker('logs','--tail','10',instance);
        console.error('Fixture restart state:',after.state,stderr.toString().match(/Orch: [\w :;.-]+|curl: \(\d+\)|OSError: \[Errno \d+\]/g));
      }
      assert.equal(after.state,'running');
      return {accepted:true,instance,operation:after.revision};
    }};
  const token='orch_cold_'+randomBytes(32).toString('base64url');
  const policy={origin:transport.origin,workspace:transport.workspace,provider,node_id,instance,expires:Date.now()+300000,maxStartCents:0};
  const journal=await realpath(await mkdtemp(join(dir,'cold-')));
  const server=createServer(service.createColdService({...policy,journal,maxStarts:1,
    tokenHash:createHash('sha256').update(token).digest('hex')},coldAdapter));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    const endpoint='http://127.0.0.1:'+server.address().port;
    const cli=fileURLToPath(new URL('../../apps/orch-cli/compute/orch.cjs',import.meta.url));
    async function invoke(...args) {
      const {stdout}=await promisify(execFile)(process.execPath,[cli,'compute','cold-start','--pin',node_id,...args],
        {windowsHide:true,timeout:150000,env:{...process.env,ORCH_COMPUTE_SESSION:JSON.stringify(auth),
          ORCH_COLD_GRANT:JSON.stringify({...policy,endpoint,version:1,token})}});
      assert.ok(!stdout.includes(token) && !stdout.includes(instance));return JSON.parse(stdout);
    }
    const plan=await invoke();assert.equal(plan.state,'stopped');assert.equal(count,0);
    const result=await invoke('--auto');
    assert.equal(count,1);assert.equal(result.vendor.instanceHash,plan.instanceHash);
    assert.equal(result.vendor.to,'running');assert.equal(result.node_id,node_id);
    assert.notEqual(result.vendor.previousRevisionHash,result.vendor.revisionHash);
    assert.ok(result.beats[1]>result.beats[0]);
    const observed=await invoke('--status');assert.equal(observed.observedOnly,true);
    assert.equal(observed.operationHash,result.vendor.operationHash);assert.equal(count,1);
    console.log('PASS local CLI --auto Docker stop/start',provider,'same container, new launcher heartbeat pair',result.beats);
    return result.launcherHash;
  } finally {server.close();server.closeAllConnections();}
}
