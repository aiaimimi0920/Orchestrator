import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {CloudControl} from '../../apps/orch-cf-worker/account/cloud-control.mjs';
import {resumeAdapter} from '../../apps/orch-cf-worker/account/cloud-providers.mjs';
import {sessionLink} from '../../apps/orch-cf-worker/account/cloud-recovery.mjs';

const token='orch_node_'+'a'.repeat(48),workspace='b'.repeat(64);
const node_id=`orch-cloud-codex_cloud-${'c'.repeat(32)}-default`;
const sha=data=>createHash('sha256').update(data).digest('hex');
function fixture(t,env={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE nodes(node_id TEXT PRIMARY KEY,token_sha256 TEXT,online INTEGER,updated_at_ms INTEGER DEFAULT 0);
    CREATE TABLE node_sessions(node_id TEXT PRIMARY KEY);
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,state TEXT,assigned_node_id TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,record_json TEXT)`);
  db.prepare('INSERT INTO nodes(node_id,token_sha256,online) VALUES(?,?,0)').run(node_id,sha(token));
  let alarm=Date.now()+60000;
  const storage={sql:{exec:(sql,...args)=>{
    const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};
  }},transactionSync:fn=>fn(),getAlarm:async()=>alarm,setAlarm:async value=>{alarm=value;}};
  const hub=new CloudControl(storage,env,workspace);
  const call=async(action,params={},owner=true,status=200)=>{
    const req=new Request('https://fixture.invalid/v1/cloud-control',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action,node_id,...params})});
    const response=await hub.handle(req,owner);
    assert.equal(response.status,status,action);return response.json();
  };
  return {call,db,hub,storage};
}

test('session bookmarks only preserve known provider conversation routes and matching projects',async t=>{
  const {call}=fixture(t),uuid=crypto.randomUUID(),project=crypto.randomUUID();
  const codex=`https://chatgpt.com/local/${uuid}`,muse=`https://muse.ai/thread/${uuid}`;
  const ag=`https://antigravity.google.com/remote/${uuid}?project=${project}`;
  assert.equal((await call('bind_session',{link:codex})).link,codex);
  assert.equal((await call('status'))[0].link,codex);
  await call('bind_session',{link:muse},true,400);
  await call('bind_session',{link:codex,token},false,403);
  assert.equal(sessionLink(node_id.replace('codex_cloud','muse_vm'),muse),muse);
  const target=node_id.replace('codex_cloud','antigravity_remote').replace('default',project);
  assert.equal(sessionLink(target,ag+'&tab=example'),ag);
  assert.equal(sessionLink(target,ag+'2'),null);
  for(const link of [codex+'?auth=a',codex+'#a',codex.replace('.com','.com.invalid'),codex.replace('https:','http:'),codex.replace('//','//id@'),'javascript:x'])
    assert.equal(sessionLink(node_id,link),null);
});

test('cold recovery rotates only after explicit approval and a matching second claim, never marks online',async t=>{
  const {call,db}=fixture(t),next='orch_node_'+'d'.repeat(48);
  const {attempt,expires_at_ms}=await call('recover');
  await call('continue_recovery',{token},false,403);
  assert.deepEqual(await call('continue_recovery'),{attempt,expires_at_ms,approved:false,claimed:false});
  await call('recover',{},true,409);await call('wake',{},true,409);
  const candidate={attempt,token:next};
  const {pin}=await call('restore',candidate,false);
  assert.match(pin,/^\d{8}$/);
  await call('restore',{attempt,token:'orch_node_'+'e'.repeat(48)},false,409);
  await call('confirm_recovery',{attempt,pin},false,403);
  await call('confirm_recovery',{attempt,pin});
  assert.deepEqual(await call('continue_recovery'),{attempt,expires_at_ms,approved:true,claimed:true});
  assert.ok(db.prepare('SELECT token_sha256 FROM nodes').get().token_sha256===sha(token));
  const results=await Promise.all([call('restore',candidate,false),call('restore',candidate,false,410)]);
  assert.ok(results[0].restored);
  await call('continue_recovery',{},true,410);
  assert.equal(db.prepare('SELECT online FROM nodes').get().online,0);
  await call('poll',{token,mode:'active'},false,403);
  await call('poll',{token:next,mode:'active'},false);
  await call('recover',{},true,409);
});

test('expired attempts, stale approvals, old connection or unfinished tasks fence VM replacement',async t=>{
  const {call,db}=fixture(t),next='orch_node_'+'d'.repeat(48);
  const first=await call('recover');
  await call('cancel_recovery',{attempt:first.attempt});
  const {attempt}=await call('recover');
  await call('cancel_recovery',{attempt:first.attempt},true,410);
  const {pin}=await call('restore',{attempt,token:next},false);
  for(const status of [409,409,410]) await call('confirm_recovery',{attempt,pin:pin==='00000000'?'00000001':'00000000'},true,status);
  await call('confirm_recovery',{attempt,pin},true,410);
  for(const sql of ['UPDATE orch_recovery SET expires=0','UPDATE nodes SET updated_at_ms=updated_at_ms+1',
    `INSERT INTO node_sessions VALUES('${node_id}')`,
    `INSERT INTO tasks VALUES('x','queued',NULL,0,0,'{"req":{"pinned_node_id":"${node_id}"}}')`]) {
    const {attempt}=await call('recover');
    const {pin}=await call('restore',{attempt,token:next},false);
    await call('confirm_recovery',{attempt,pin});
    db.exec(sql);
    await call('restore',{attempt,token:next},false,sql.includes('expires')?410:409);
    assert.ok(db.prepare('SELECT token_sha256 FROM nodes').get().token_sha256===sha(token));
    db.exec('DELETE FROM node_sessions');
  }
  await call('recover',{},true,409);
});

test('private provider adapters restrict targets, identity and reply semantics',async()=>{
  for(const [provider,binding,field,status,result] of [['codex_cloud','ORCH_CODEX_RESUME','environment',202,'waking'],
    ['antigravity_remote','ORCH_ANTIGRAVITY_RESUME','project',410,'reclaimed'],['muse_vm','ORCH_MUSE_RESUME','vm',403,'reauth']]) {
    const id=node_id.replace('codex_cloud',provider);
    const env={[binding]:{fetch:async req=>{
      assert.equal(req.redirect,'manual');assert.equal(req.headers.get('Idempotency-Key'),'fixture');
      assert.deepEqual(await req.json(),{provider,workspace,node_id:id,[field]:'default'});
      return new Response(null,{status});
    }}};
    assert.equal(await resumeAdapter(env,workspace,id)('fixture'),result);
    assert.equal(resumeAdapter({},workspace,id),null);
    if(field==='project') assert.equal(resumeAdapter(env,workspace,id.replace('default','outside-of-project')),null);
  }
});

test('cold wake is owner-only, single-flight and not online until the engine accepts a node',async t=>{
  let count=0;
  const {call,db}=fixture(t,{ORCH_CODEX_RESUME:{fetch:async()=>{count++;return new Response(null,{status:202});}}});
  assert.equal((await call('status'))[0].resumable,true);
  await call('wake',{token},false,403);
  assert.equal((await call('wake')).accepted,true);
  await call('wake',{},true,409);
  assert.equal(count,1);
  assert.equal(db.prepare('SELECT online FROM nodes').get().online,0);
  assert.equal((await call('status'))[0].mode,'waking');
  db.exec('UPDATE orch_standby SET deadline=0');
  assert.equal((await call('status'))[0].mode,'offline');
  await call('reclaimed');await call('wake',{},true,409);
});

test('stale launcher, rotated token and active dispatch reject control actions',async t=>{
  const {call,db}=fixture(t);
  await call('poll',{mode:'active',token},false);
  db.exec(`UPDATE nodes SET online=1; INSERT INTO tasks VALUES('t','running','${node_id}',0,0,'{}')`);
  await call('sleep',{},true,409);
  db.exec(`UPDATE tasks SET state='succeeded'`);
  await call('sleep');
  assert.equal((await call('poll',{mode:'active',token},false)).intent,'sleep');
  db.exec(`UPDATE nodes SET online=0,token_sha256='rotated'; UPDATE orch_standby SET seen=1`);
  await call('poll',{mode:'standby',token},false,403);
  await call('wake',{},true,409);
  assert.equal((await call('status'))[0].mode,'offline');
});

test('only approved single-file outputs, ordered immutable chunks and expiring tenant storage',async t=>{
  const {call,db,hub,storage}=fixture(t);
  const add=(name,approval=true)=>db.prepare(`INSERT OR REPLACE INTO tasks VALUES('t','awaiting_approval',NULL,0,0,?)`).run(
    JSON.stringify({req:{requires_approval:approval,pinned_node_id:node_id,project_id:'build',payload:{kind:'build_test',command:'rustc',args:['x.rs','-o',name]}}}));
  const task='t',part={token,task,idx:0,size:3,data:'YWJj',hash:sha('abc')};
  add('../node.json');await call('collect',{task},true,400);
  add('out',false);await call('collect',{task},true,400);
  const alarm=await storage.getAlarm();
  add('out');await call('collect',{task});assert.equal(await storage.getAlarm(),alarm);
  await call('part',part,false,409);
  db.exec(`UPDATE tasks SET state='succeeded',assigned_node_id='${node_id}'`);
  await call('part',{...part,idx:1},false,400);
  await call('part',{...part,size:17*1024*1024},false,400);
  await call('part',part,false);
  await call('part',part,false,409);
  await call('read',{task,token},false,403);
  assert.equal((await call('read',{task,idx:0})).data,part.data);
  db.exec('UPDATE orch_returns SET expires=0');hub.expire();
  await call('read',{task},true,410);
  assert.equal(db.prepare('SELECT count(*) AS n FROM orch_return_parts').get().n,0);
});
