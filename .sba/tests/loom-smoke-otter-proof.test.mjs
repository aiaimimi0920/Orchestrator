import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {dispatchProof} from './loom-smoke-otter-tasks.mjs';
import {peerCommand,peerOptions} from './loom-smoke-otter-peer.mjs';
import {otterTestExecutable} from './loom-smoke-otter-client.mjs';

test('proof: physical peer is opt-in and never downgrades to ephemeral or loopback implicitly',()=>{
  const installation='a'.repeat(32),run='b'.repeat(32);
  const args=['--otter-proof','--otter-ssh','test-pc','TEST-PC',installation,run];
  assert.equal(peerOptions(['--otter-proof']),null);
  assert.deepEqual(peerOptions(args),{alias:'test-pc',computer:'TEST-PC',installation,run,mode:'paired'});
  assert.equal(peerOptions([...args,'--otter-ephemeral']).mode,'ephemeral');
  for(const bad of [args.slice(1),args.slice(0,-1),[...args,'--otter-ssh'],['--otter-ephemeral'],
    ['--otter-ssh=test-pc'],['--otter-sshh'],[...args,'--otter-ephemeral','--otter-ephemeral'],
    args.with(2,'-F'),args.with(2,'server & command'),args.with(3,'..'),args.with(4,'../staging'),
    args.with(5,installation),args.with(5,run+';')]) assert.throws(()=>peerOptions(bad));
  assert.throws(()=>otterTestExecutable(args),/requires --otter-test-exe/);
});

test('proof: native LAN explicitly disables SSH forwarding and cannot silently select loopback',()=>{
  const run='b'.repeat(32),args=['--otter-proof','--otter-ssh','test-pc','TEST-PC','a'.repeat(32),run];
  const lan=['--otter-lan','192.168.1.10','8766'];
  const options=peerOptions([...args,...lan]),origin='https://192.168.1.10:8766';
  assert.deepEqual(options.lan,{host:'192.168.1.10',port:8766});
  assert.equal(options.mode,'paired');
  const command=peerCommand(options,origin);
  assert.ok(command.includes('ClearAllForwardings=yes') && !command.includes('-R'));
  assert.deepEqual(command.slice(-4),['direct',run,'8766','192.168.1.10']);
  assert.throws(()=>peerCommand(options,'https://127.0.0.1:8766'));
  assert.throws(()=>peerCommand(peerOptions(args),origin));
  assert.ok(peerCommand(peerOptions(args),'https://127.0.0.1:4433').includes('-R'));
  for(const argv of [lan,[...args,...lan,...lan],[...args,...lan.slice(0,-1)],
    [...args,'--otter-lan','127.0.0.1','8766'],[...args,'--otter-lan','192.168.1.1','22']]) {
    assert.throws(()=>peerOptions(argv));
  }
});

const node='orch-loom-'+'1'.repeat(64),taskId='task_0123456789abcdef',executor='pc-test';
const sha=data=>createHash('sha256').update(data).digest('hex');

// Synthesize only the COFF framing required by the verifier. No processes or network.
function object(tag) {
  const result=Buffer.alloc(64+500000);
  result.writeUInt16LE(0x8664,0);
  result.writeUInt16LE(1,2);
  result.write('.rdata',20);
  result.writeUInt32LE(500000,36);
  result.writeUInt32LE(64,40);
  result.writeUInt32LE(0x40000040,56);
  result.fill(0x5a,64);
  result.write(tag,64);
  return result;
}

function fixture(t,fault) {
  const root=realpathSync(tmpdir()),destination=mkdtempSync(join(root,'orch-proof-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(destination)),root);
    rmSync(destination,{recursive:true});
  });
  let source,bytes,task,reads=0;
  const calls={submits:0,approvals:0,parts:[]};
  const staged=async text=>{
    source=text;
    for(const key of ['COMPUTERNAME','ORCH_TASK_ID','ORCH_TURN_COUNT','ORCH_RETRY_COUNT'])
      assert.ok(text.includes(`env!("${key}")`));
    assert.ok(!text.includes(executor) && !text.includes(taskId));
  };
  const inspect=async()=>{
    if(!bytes) return fault==='existing' || (fault==='early' && task) ? {size:1,sha256:'wrong'} : null;
    return {size:bytes.length,sha256:fault==='remote'?'1'.repeat(64):sha(bytes).toUpperCase()};
  };
  async function api(path,body) {
    if(path==='tasks') {
      calls.submits++;
      assert.equal(body.project_id,'build');
      assert.equal(body.pinned_node_id,node);
      assert.equal(body.requires_approval,true);
      assert.equal(body.max_retries,0);
      assert.equal(body.retry_on_disconnect,false);
      assert.equal(body.payload.kind,'build_test');
      assert.deepEqual(body.payload.args,['--crate-type=lib','--emit=obj','proof.rs','-o','proof.obj']);
      task={task_id:taskId,req:structuredClone(body),retry_count:0,created_at_ms:100,assigned_node_id:null,
        state:'awaiting_approval',summary:'do-not-persist',granted_leases:[{credential_value:'do-not-persist'}]};
      if(fault==='pin') task.req.pinned_node_id='other';
      return task;
    }
    if(path===`tasks/${taskId}/approve`) {
      calls.approvals++;
      assert.deepEqual(body,{approved:true});
      if(fault==='uncertain') throw new Error('approval transport lost');
      return {...task,state:'dispatched',assigned_node_id:fault==='route'?'other':node};
    }
    if(path===`tasks/${taskId}`) {
      assert.equal(body,undefined);
      const record={...task,assigned_node_id:node};
      if(!reads++) return {...record,state:'running',retry_count:fault==='retry'?1:0};
      const challenge=source.match(/orch\.otter\.proof\.v1:([0-9a-f]{48}):/)[1];
      const prefix='orch.otter.proof.v1:'+(fault==='replay'?'0'.repeat(48):challenge);
      const host=fault==='host'?'OTHER':'PC-TEST',id=fault==='task'?'task_0000000000000000':taskId;
      bytes=object(`${prefix}:${host}:${id}:0:0:end`);
      if(fault==='coff') bytes.writeUInt16LE(0,0);
      if(fault==='section') bytes.writeUInt32LE(10,36);
      return {...record,state:'succeeded',exit_code:0,updated_at_ms:200};
    }
    assert.equal(path,'loom-outputs');
    const {idx,...request}=body;
    assert.deepEqual(request,{action:'read',node_id:node,task:taskId});
    if(idx===undefined) return {name:'proof.obj',size:bytes.length,hash:sha(bytes),parts:fault==='short'?1:2};
    calls.parts.push(idx);
    const part=Buffer.from(bytes.subarray(idx*384*1024,(idx+1)*384*1024));
    if(fault==='tamper') part[0]^=1;
    const data=part.toString('base64');
    return {data:fault==='malformed'?data+'\n':data};
  }
  const until=async(_,probe)=>{assert.equal(await probe(),false);assert.equal(await probe(),true);};
  return {destination,calls,run:()=>dispatchProof({api,until,node,deviceId:'device-1',rustc:'do-not-persist',
    executor,stage:staged,inspect,destination})};
}

test('dispatchProof binds a single approval to a fresh host, task and multipart object',async t=>{
  const challenges=new Set();
  for(let n=0;n<2;n++) {
    const {destination,calls,run}=fixture(t);
    const receipt=await run();
    assert.deepEqual(calls,{submits:1,approvals:1,parts:[0,1]});
    assert.deepEqual(readdirSync(destination).sort(),['proof.obj','proof.rs','receipt.json']);
    const read=name=>readFileSync(join(destination,name));
    assert.deepEqual(JSON.parse(read('receipt.json')),receipt);
    for(const name of readdirSync(destination)) assert.ok(!read(name).includes('do-not-persist'));
    assert.equal(receipt.taskId,taskId);
    assert.equal(receipt.nodeId,node);
    assert.equal(receipt.executor,executor);
    assert.deepEqual(receipt.approval,{before:'awaiting_approval',after:'dispatched',outputAbsent:true});
    assert.equal(receipt.sha256,sha(read('proof.obj')));
    assert.equal(receipt.sourceSha256,sha(read('proof.rs')));
    assert.ok(read('proof.obj').includes(receipt.challenge) && read('proof.rs').includes(receipt.challenge));
    challenges.add(receipt.challenge);
  }
  assert.equal(challenges.size,2);
});

for(const [fault,reason] of Object.entries({
  existing:/preexisting/,early:/before approval/,pin:/request changed/,route:/assignment/,
  uncertain:/transport lost/,retry:/retried/,host:/identity or attempt/,task:/identity or attempt/,
  replay:/identity or attempt/,coff:/AMD64 COFF/,section:/outside initialized/,remote:/executor file/,
  short:/metadata/,malformed:/part length/,tamper:/digest mismatch/,
})) test(`dispatchProof rejects ${fault} without replay or false receipt`,async t=>{
  const {destination,calls,run}=fixture(t,fault);
  await assert.rejects(run,reason);
  assert.equal(calls.submits,fault==='existing'?0:1);
  assert.equal(calls.approvals,['existing','early','pin'].includes(fault)?0:1);
  assert.deepEqual(readdirSync(destination),[]);
});

test('dispatchProof never overwrites evidence',async t=>{
  const {destination,calls,run}=fixture(t);
  writeFileSync(join(destination,'receipt.json'),'keep',{flag:'wx'});
  await assert.rejects(run,/must be empty/);
  assert.equal(calls.submits,0);
  assert.equal(readFileSync(join(destination,'receipt.json'),'utf8'),'keep');
});
