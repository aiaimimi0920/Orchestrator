import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadObject, sha } from '../wire.mjs';
import { artifacts, sharedArtifact, watchApplication } from '../managed.mjs';
import { projectUnits } from '../controller.js';
import { pairingCode } from '../personal.mjs';

test('watch wakes once per changed cursor, aborts a pending read without a fault', async () => {
  const stop = new AbortController(), seen = [], errors = [];
  let notified = 0;
  const hub = Object.assign(async (path, body, signal) => {
    assert.equal(path, '/watch');
    seen.push(body.cursor);
    if (seen.length === 4) {
      stop.abort();
      signal.throwIfAborted();
    }
    return {cursor: (seen.length === 3 ? 'b' : 'a').repeat(43)};
  }, {project:'test'});
  await watchApplication(hub, {notify:()=>notified++}, (e)=>errors.push(e), stop.signal);
  assert.equal(notified, 2);
  assert.deepEqual(seen, [undefined, 'a'.repeat(43), 'a'.repeat(43), 'b'.repeat(43)]);
  assert.deepEqual(errors, []);
});

test('personal pairing requires the selected workspace and a single one-time code', () => {
  const workspace = 'a'.repeat(64), code = 'orch_pair_' + 'd'.repeat(24);
  const config = {personal:true, application:{workspace}};
  assert.equal(pairingCode(config, `${workspace}.${code}\r\n`), code);
  for (const text of [code, `${workspace}.${code}\n${code}`, `${'b'.repeat(64)}.${code}`])
    assert.throws(() => pairingCode(config, text), /invalid personal workspace/);
});

test('broken streams restart at the exact offset and acknowledge verified bytes only', async () => {
  const bytes = Buffer.alloc(70031, 90);
  const options = {size:bytes.length, digest:sha(bytes), capability:'fixture'};
  const calls=[];
  const request = async (url,{headers}) => {
    calls.push(headers);
    if (url.endsWith('/finish')) return Response.json({finished:true});
    if (headers.Range) return new Response(bytes.subarray(17293),{status:206,headers:{
      'Content-Length':'52738','Content-Range':'bytes 17293-70030/70031'}});
    return new Response(bytes.subarray(0,17293),{headers:{'Content-Length':'70031'}});
  };
  assert.deepEqual(await downloadObject('fixture',options,request),bytes);
  assert.equal(calls.length,3);
  assert.equal(calls[1].Range,'bytes=17293-');
  assert.equal(new Set(calls.map(c=>c['X-Transfer-Id'])).size,1);
  await assert.rejects(downloadObject('fixture',{...options,digest:'bad'},request),/incomplete/);
  assert.equal(calls.length,5);
  await assert.rejects(downloadObject('fixture',options,async()=>new Response(null,{status:401})),/range/);
});

test('encrypted L3 survives controller restart, rejects corruption and other trust groups', async () => {
  const store=new Map(), faults=[];
  const hub=Object.assign(async(path,data)=>data?store.set(path,data.toString()):{value:store.get(path)}, {project:'private'});
  const input=()=>({scope:'private',owner:'one',version:'v',stage:'dev',leaseSeconds:45,
    source:{language:'cpp',files:{a:'test'}},problem:{profile:'standard',type:'standard'}});
  const prepare=(t,trustGroup='a')=>sharedArtifact(artifacts(),hub,'1'.repeat(64),{node:'pc',location:'local',trustGroup},t,e=>faults.push(e));
  const save=await prepare(input());
  const artifact=Buffer.from('only binary').toString('base64');
  await save({artifact});
  const [[path,cipher]]=store;
  assert.ok(!cipher.includes(artifact));
  const same=input(),peer=input();await prepare(same);await prepare(peer,'b');
  assert.equal(same.artifact,artifact);assert.equal(peer.artifact,undefined);
  store.set(path,'invalid');const bad=input();await prepare(bad);
  assert.equal(bad.artifact,undefined);assert.equal(faults.length,1);
});

test('only opt-in Loom evaluators scale; pressure still wins',()=>{
  const p={node:'orch-loom-pc',workspace:'build',profiles:{},slots:4,memoryMB:512};
  const h={node_id:p.node,online:true,last_heartbeat_ms:1,tags:['loom-managed-v1'],workspaces:[{project_id:'build'}],
    metrics:{max_concurrency:3,free_mem_mib:16384,free_disk_gib:32,cpu_usage_pct:10,active_tasks:0}};
  const slots=()=>projectUnits([p],[h],new Map(),new Map(),1)[0].slots;
  assert.equal(slots(),1);h.tags.push('loom-eval-v1:3:/usr/bin/node');assert.equal(slots(),3);
  h.metrics.cpu_usage_pct=92;assert.equal(slots(),1);
});
