import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {digest,random,sha256Hex} from '../../apps/orch-cf-worker/account/identity.mjs';
import {RemoteProbe,probeBinding,probePath,remoteProof} from '../../apps/orch-cf-worker/account/remote-probe.mjs';

const workspace='e'.repeat(64),project=crypto.randomUUID(),id='1'.repeat(32),compiler='2'.repeat(64);
const url='https://fixture.invalid'+probePath;
async function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const slot=Date.now()+10000,secret=random(),proof=await digest(secret);
  const env={ORCH_AG_PROBE_BINDING:`${workspace}:${project}:${proof}`};
  const binding=probeBinding(env,workspace);
  let now=slot-10000,alarm=now+1000;
  t.mock.method(Date,'now',()=>now);
  const storage={sql:{exec:(q,...args)=>{const rows=db.prepare(q).all(...args);return {toArray:()=>rows};}},
    getAlarm:async()=>alarm,setAlarm:async due=>{alarm=due;}};
  const probe=new RemoteProbe(storage);
  const call=(owner,action,data={},b=binding)=>probe.handle(new Request(url,{method:'POST',
    headers:{'Content-Type':'application/json','X-Orch-Remote-Proof':b.proof},
    body:JSON.stringify({id,project,action,...data})}),owner,b);
  const plan={compiler,slot};
  const arm=async()=>{
    const r=await call(true,'arm',{...plan,approved:true});assert.equal(r.status,200);
    assert.equal(alarm,now+1000);now=slot;
  };
  return {probe,secret,proof,env,slot,plan,arm,call,at:stamp=>{now=stamp;}};
}
async function sample(grant) {
  const bytes=Buffer.alloc(150);bytes.set([127,69,76,70,2,1,1]);bytes[18]=62;
  bytes.write('orch-cloud-probe:42:'+grant.agent,64);
  return {...grant,artifact:bytes.toString('base64'),size:bytes.length,hash:await sha256Hex(bytes)};
}

test('only the configured workspace and project proxy can authenticate',async t=>{
  const {env,secret,proof}=await fixture(t);
  assert.equal(probeBinding({},workspace),undefined);
  assert.equal(probeBinding(env,'a'.repeat(64)),undefined);
  const verify=headers=>remoteProof(new Request(url,{headers}),env,workspace);
  assert.equal(await verify({'X-Orch-Remote':secret}),proof);
  for(const headers of [{},{'X-Orch-Remote-Proof':proof},{'X-Orch-Remote':proof},
    {'X-Orch-Remote':secret,Cookie:'no'},{'X-Orch-Remote':secret,Authorization:'Bearer no'}])
    assert.equal(await verify(headers),undefined);
});

test('without an operator pin only an explicit per-job owner pin enables the project',async t=>{
  const {plan,probe,secret,proof,slot,at}=await fixture(t);
  const request=new Request(url,{headers:{'X-Orch-Remote':secret}});
  assert.equal(await remoteProof(request,{},workspace),proof);
  assert.equal(await remoteProof(request,{ORCH_AG_PROBE_BINDING:''},workspace),undefined);
  const send=(owner,action,data={},pin=proof)=>probe.handle(new Request(url,{method:'POST',
    headers:{'Content-Type':'application/json',...(!owner?{'X-Orch-Remote-Proof':pin}:{})},
    body:JSON.stringify({id,project,action,...data})}),owner);
  const args={...plan,approved:true,proxyDigest:proof};
  assert.equal((await send(false,'arm',args)).status,403);
  assert.equal((await send(true,'arm',{...args,proxyDigest:null})).status,403);
  assert.equal((await send(true,'arm',args)).status,200);
  at(slot);
  assert.equal((await send(false,'claim',plan,random())).status,403);
  assert.equal((await send(false,'claim',{...plan,project:crypto.randomUUID()})).status,409);
  const grant=await (await send(false,'claim',plan)).json();
  const data=await sample(grant);
  assert.equal((await send(false,'result',data)).status,200);
  assert.equal((await (await send(true,'read')).json()).artifact,data.artifact);
});

test('strict approval and time fences; an expired slot cannot be reclaimed',async t=>{
  const {plan,arm,call,at,slot,probe}=await fixture(t);
  assert.equal((await call(false,'arm',{...plan,approved:true})).status,403);
  for(const change of [{approved:false},{slot:Date.now()},{slot:Date.now()+86400001},{command:'sh'},
    {compiler:null},{node_id:'existing'},{project:crypto.randomUUID()}])
    assert.equal((await call(true,'arm',{...plan,approved:true,...change})).status,400);
  await arm();at(slot-1);
  assert.equal((await call(false,'claim',plan)).status,409);
  assert.equal((await call(true,'arm',{...plan,approved:true,id:'3'.repeat(32)})).status,409);
  at(slot);
  assert.equal((await call(false,'claim',{...plan,compiler:'a'.repeat(64)})).status,409);
  assert.equal((await call(false,'claim',plan,{project,proof:random()})).status,403);
  at(slot+780000);
  assert.equal((await call(false,'claim',plan)).status,409);
  at(slot+86400000);await probe.maintain();
  assert.equal((await call(true,'status')).status,403);
  assert.equal(probe.one('SELECT count(*) AS n FROM orch_remote_probe').n,0);
});

test('single winner, non-exportable ticket hash, cancellation and credential rotation',async t=>{
  const {plan,arm,call,probe}=await fixture(t);await arm();
  const race=await Promise.all([call(false,'claim',plan),call(false,'claim',plan)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const grant=await race.find(r=>r.ok).json();
  assert.match(grant.agent,/^ag-temp-/);
  assert.equal(probe.one('SELECT ticket FROM orch_remote_probe').ticket,await digest(grant.ticket));
  const row=await (await call(true,'status')).json();
  for(const k of ['proof','ticket','artifact']) assert.ok(!(k in row));
  const data=await sample(grant);
  assert.equal((await call(false,'result',data,{project,proof:random()})).status,403);
  assert.equal((await call(true,'stop')).status,200);
  assert.equal((await call(false,'result',data)).status,403);
  assert.equal((await call(false,'claim',plan)).status,403);
  assert.equal((await call(true,'read')).status,409);
});

test('fixed output must match this claim; consume once, offline read detects corruption',async t=>{
  const {plan,arm,call,probe}=await fixture(t);await arm();
  const grant=await (await call(false,'claim',plan)).json();
  const data=await sample(grant);
  for(const change of [{agent:'old'},{ticket:random()},{compiler:'a'.repeat(64)},{slot:plan.slot+1}])
    assert.equal((await call(false,'result',{...data,...change})).status,403);
  const stale=await sample({...grant,agent:'ag-temp-'+crypto.randomUUID()});
  for(const change of [{...stale,agent:grant.agent},{size:800000},{hash:'0'.repeat(64)},{artifact:'invalid'},{args:[]}])
    assert.equal((await call(false,'result',{...data,...change})).status,400);
  const race=await Promise.all([call(false,'result',data),call(false,'result',data)]);
  assert.equal(race.filter(r=>r.ok).length,1);
  assert.equal((await call(false,'read')).status,400);
  assert.equal((await (await call(true,'read')).json()).artifact,data.artifact);
  probe.sql.exec("UPDATE orch_remote_probe SET artifact='invalid'").toArray();
  assert.equal((await call(true,'read')).status,409);
});

test('a late result cannot complete the job even when it holds the correct ticket',async t=>{
  const {plan,arm,call,at,slot}=await fixture(t);await arm();
  const grant=await (await call(false,'claim',plan)).json();at(slot+900000);
  assert.equal((await call(false,'result',await sample(grant))).status,409);
  assert.equal((await call(true,'read')).status,409);
});
