// One approval, one pinned build, and an independently inspectable COFF return.
// The caller owns transport, workspace isolation and the empty evidence directory.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const block=384*1024,payloadSize=500000,scope='orch.otter.proof.v1';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

// Neither the target name nor the Hub-assigned task ID is a source literal.
function program(challenge) {
  return `#[no_mangle]
pub static ORCH_PROOF: [u8; ${payloadSize}] = {
    let tag = concat!("${scope}:${challenge}:", env!("COMPUTERNAME"), ":", env!("ORCH_TASK_ID"),
        ":", env!("ORCH_TURN_COUNT"), ":", env!("ORCH_RETRY_COUNT"), ":end").as_bytes();
    let mut output = [0x5a; ${payloadSize}];
    let mut i = 0;
    while i < tag.len() {
        output[i] = tag[i];
        i += 1;
    }
    output
};
`;
}

function checkObject(bytes,challenge,executor,taskId) {
  const count=bytes.readUInt16LE(2),tableEnd=20+40*count;
  assert.ok(bytes.readUInt16LE(0)===0x8664 && bytes.readUInt16LE(16)===0 && count>0 &&
    tableEnd<=bytes.length,'expected AMD64 COFF object');
  const prefix=`${scope}:${challenge}:`,at=bytes.indexOf(prefix);
  const name=at+prefix.length,suffix=name+Buffer.byteLength(executor),end=`:${taskId}:0:0:end`;
  assert.ok(at>=tableEnd && bytes.lastIndexOf(prefix)===at &&
    bytes.subarray(name,suffix).toString('utf8').toLowerCase()===executor.toLowerCase() &&
    bytes.subarray(suffix,suffix+end.length).equals(Buffer.from(end)),'unexpected build identity or attempt');
  // A marker appended to an unrelated object is not compiler output.
  for(let p=20;p<tableEnd;p+=40) {
    const size=bytes.readUInt32LE(p+16),start=bytes.readUInt32LE(p+20);
    if((bytes.readUInt32LE(p+36)&0x40) && start>=tableEnd && start<=at &&
        at+payloadSize<=start+size && start+size<=bytes.length) {
      assert.ok(bytes.subarray(suffix+end.length,at+payloadSize).every(v=>v===0x5a),'invalid proof data');
      return;
    }
  }
  assert.fail('proof is outside initialized COFF data');
}

async function readObject(api,node,task,local) {
  const read={action:'read',node_id:node,task};
  const meta=await api('loom-outputs',read);
  assert.ok(meta?.name==='proof.obj' && Number.isSafeInteger(meta.size) && meta.size>block &&
    meta.size<=16*1024*1024 && meta.parts===Math.ceil(meta.size/block) &&
    typeof meta.hash==='string' && /^[0-9a-f]{64}$/.test(meta.hash),'invalid proof metadata');
  assert.ok(local?.size===meta.size && typeof local.sha256==='string' &&
    local.sha256.toLowerCase()===meta.hash,'proof does not match executor file');
  const parts=[];
  for(let idx=0;idx<meta.parts;idx++) {
    const {data}=await api('loom-outputs',{...read,idx});
    const size=Math.min(block,meta.size-idx*block);
    assert.ok(typeof data==='string' && data.length===4*Math.ceil(size/3),'wrong proof part length');
    const part=Buffer.from(data,'base64');
    assert.ok(part.length===size && part.toString('base64')===data,'invalid proof part encoding');
    parts.push(part);
  }
  const bytes=Buffer.concat(parts);
  assert.ok(sha(bytes)===meta.hash,'proof return digest mismatch');
  return {bytes,sha256:meta.hash,parts:meta.parts};
}

export async function dispatchProof({api,until,node,deviceId,rustc,executor,stage,inspect,destination}) {
  assert.ok(typeof node==='string' && /^orch-loom-[a-f0-9]{64}$/.test(node) &&
    typeof deviceId==='string' && /^[\w.:-]{1,128}$/.test(deviceId) &&
    typeof executor==='string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(executor),'invalid target identity');
  assert.ok(readdirSync(destination).length===0,'proof destination must be empty');
  const challenge=randomBytes(24).toString('hex'),source=program(challenge);
  await stage(source);
  assert.ok(await inspect()===null,'preexisting proof.obj');
  const request={title:'Otter proof '+challenge,project_id:'build',pinned_node_id:node,
    required_tags:['loom-output-v1'],requires_approval:true,max_retries:0,retry_on_disconnect:false,
    payload:{kind:'build_test',command:rustc,args:['--crate-type=lib','--emit=obj','proof.rs','-o','proof.obj'],env:{}}};
  const pending=await api('tasks',request),taskId=pending?.task_id,createdAtMs=pending?.created_at_ms;
  assert.ok(typeof taskId==='string' && /^task_(?:[a-f0-9]{16}|[sw][a-f0-9]{32})$/.test(taskId) &&
    Number.isSafeInteger(createdAtMs) && createdAtMs>0,'invalid proof task identity');
  function checkTask(record,waiting=false) {
    assert.ok(record?.task_id===taskId && record.created_at_ms===createdAtMs && record.retry_count===0 &&
      Object.entries(request).every(([key,value])=>isDeepStrictEqual(record.req?.[key],value)),
    'proof request changed or retried');
    assert.ok(waiting ? record.state==='awaiting_approval' && record.assigned_node_id===null :
      record.assigned_node_id===node && ['dispatched','running','succeeded'].includes(record.state),
    'unexpected proof assignment or state');
  }
  checkTask(pending,true);
  assert.ok(await inspect()===null,'proof ran before approval');
  // Never retry either mutation, including on an ambiguous transport failure.
  const path='tasks/'+taskId;
  const approved=await api(path+'/approve',{approved:true});
  checkTask(approved);
  let done;
  await until('pinned proof build',async()=>{
    done=await api(path);
    checkTask(done);
    return done.state==='succeeded';
  },120000);
  assert.ok(done.state==='succeeded' && done.exit_code===0 && Number.isSafeInteger(done.updated_at_ms),
    'proof did not complete successfully');
  const {bytes,sha256,parts}=await readObject(api,node,taskId,await inspect());
  checkObject(bytes,challenge,executor,taskId);
  // Whitelist only non-secret evidence. Never persist transport responses or compiler paths.
  const receipt={schema:scope,deviceId,nodeId:done.assigned_node_id,executor,taskId,challenge,createdAtMs,
    approval:{before:pending.state,after:approved.state,outputAbsent:true},
    completedAtMs:done.updated_at_ms,state:done.state,retryCount:done.retry_count,exitCode:done.exit_code,
    sourceSha256:sha(source),sha256,size:bytes.length,parts,coffMachine:'amd64'};
  const save=(name,data)=>writeFileSync(join(destination,name),data,{flag:'wx',mode:0o600});
  save('proof.rs',source);
  save('proof.obj',bytes);
  save('receipt.json',JSON.stringify(receipt,null,2)+'\n');
  return receipt;
}
