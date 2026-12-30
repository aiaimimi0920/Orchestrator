import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {LoomOutputs} from '../../apps/orch-cf-worker/account/loom-outputs.mjs';

const sha=v=>createHash('sha256').update(v).digest('hex');
const token='orch_node_'+'b'.repeat(48),node_id='orch-loom-'+'a'.repeat(64);
const data=Buffer.alloc(384*1024+1,43);
const first={action:'part',idx:0,created:100,token,size:data.length,hash:sha(data),data:data.subarray(0,-1).toString('base64')};
const last={...first,idx:1,data:data.subarray(-1).toString('base64')};

function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE nodes(node_id TEXT PRIMARY KEY,token_sha256 TEXT,online INTEGER,profile_json TEXT);
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY,state TEXT,assigned_node_id TEXT,created_at_ms INTEGER,record_json TEXT)`);
  db.prepare('INSERT INTO nodes VALUES(?,?,1,?)').run(node_id,sha(token),
    JSON.stringify({tags:['loom-managed-v1','loom-otter-v1','loom-output-v1','loom-bundle-v1']}));
  const req={pinned_node_id:node_id,requires_approval:true,required_tags:['loom-output-v1'],
    payload:{kind:'build_test',command:'C:\\bin\\rustc.exe',args:['source.rs','-o','new.obj']}};
  db.prepare("INSERT INTO tasks VALUES('compile','running',?,100,?)").run(node_id,JSON.stringify({req}));
  let alarm=null;
  const hub=new LoomOutputs({sql:{exec:(sql,...args)=>{
    const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};
  }},getAlarm:async()=>alarm,setAlarm:async due=>{alarm=due;},transactionSync:fn=>fn()});
  const call=async(body,owner=false,status=200)=>{
    const r=await hub.handle(new Request('https://fixture.invalid/v1/loom-outputs',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({task:'compile',node_id,...body})}),owner);
    assert.equal(r.status,status,body.action);return r.json();
  };
  return {call,db,hub,alarm:()=>alarm};
}

test('Loom upload is ordered, live and bound to the approved assignment; only owners read completed outputs',async t=>{
  const {call,db,hub,alarm}=fixture(t);
  await call(last,true,403);
  await call(first,true,400); // owner request exceeds the metadata-only limit
  await call({action:'read'},false,403);
  await call({...first,token:'orch_node_'+'c'.repeat(48)},false,403);
  await call({...first,created:99},false,403);
  await call({...first,node_id:'orch-cloud-123'},false,400);
  await call(last,false,400);
  await call(first);
  assert.ok(alarm()>Date.now());
  await call(first,false,400);
  await call({...last,hash:sha('other')},false,400);
  await call({...last,data:'AAAA'},false,400);
  db.exec('UPDATE nodes SET online=0');await call(last,false,403);
  db.exec('UPDATE nodes SET online=1');await call(last);
  await call({action:'read'},true,410);
  assert.deepEqual(await call({action:'status'},true),[]);
  db.exec("UPDATE tasks SET state='succeeded'");
  assert.deepEqual(await call({action:'read'},true),{name:'new.obj',hash:first.hash,parts:2,size:data.length});
  assert.deepEqual(await call({action:'read',idx:1},true),{data:last.data});
  await call({action:'read',idx:2},true,400);
  assert.equal((await call({action:'status'},true))[0].outputs[0].state,'ready');
  db.exec('UPDATE orch_returns SET expires=0');hub.expire();
  await call({action:'read'},true,410);
  assert.equal(db.prepare('SELECT count(*) n FROM orch_return_parts').get().n,0);
});

test('a manual token or missing profile grant cannot upload even with an approved task',async t=>{
  const {db,call}=fixture(t);
  const grant=tags=>db.prepare('UPDATE nodes SET profile_json=?').run(JSON.stringify({tags}));
  grant(['loom-output-v1','loom-otter-v1']);await call(first,false,403);
  grant(['loom-managed-v1','loom-bundle-v1']);await call(first,false,403);
  grant(['loom-managed-v1','loom-output-v1']);await call(first);
});

test('bundles require an exclusive grant, stay below 64 MiB and share reservations with cloud tasks',async t=>{
  const {db,call}=fixture(t);
  const size=64*1024*1024;
  await call({...first,size},false,400);
  db.exec(`UPDATE tasks SET record_json=json_set(record_json,'$.req.required_tags',json('["loom-output-v1","loom-bundle-v1"]'))`);
  await call(first,false,403);
  db.exec(`UPDATE tasks SET record_json=json_set(record_json,'$.req.required_tags',json('["loom-bundle-v1"]'),'$.req.payload.command','make')`);
  await call({...first,size:size+1},false,400);
  for(let i=0;i<5;i++) db.prepare('INSERT INTO orch_returns(task,node,name,expires) VALUES(?,?,?,?)').run('task-'+i,'orch-cloud-1','a',Date.now()+30000);
  await call({...first,size},false,429);
  db.exec("DELETE FROM orch_returns WHERE task='task-0'");
  await call({...first,size});
  assert.equal(db.prepare("SELECT name FROM orch_returns WHERE task='compile'").get().name,'orch-out.zip');
  await call({action:'read'},true,410);
});

test('Loom cannot push unrequested files or expose a cancelled build',async t=>{
  const {db,call,hub}=fixture(t);
  db.exec("UPDATE tasks SET assigned_node_id='other'");await call(first,false,403);
  db.prepare('UPDATE tasks SET assigned_node_id=?').run(node_id);
  db.exec("UPDATE tasks SET record_json=json_set(record_json,'$.req.required_tags',json('[]'))");
  await call(first,false,403);
  db.exec(`UPDATE tasks SET record_json=json_set(record_json,'$.req.required_tags',json('["loom-output-v1"]'))`);
  await call(first);db.exec("UPDATE tasks SET state='cancelled'");
  await call(last,false,403);hub.expire();
  assert.equal(db.prepare('SELECT count(*) n FROM orch_return_parts').get().n,0);
});
