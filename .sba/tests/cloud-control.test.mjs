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
    if(status==='race') return {status:response.status,body:await response.json()};
    assert.equal(response.status,status,action);return response.json();
  };
  return {call,db,hub,storage};
}

async function demandFixture(t) {
  const {call,db,hub,storage}=fixture(t),baseline=Date.now()-60000,task='task_s'+'d'.repeat(32);
  db.exec('ALTER TABLE nodes ADD COLUMN profile_json TEXT');
  db.prepare('UPDATE nodes SET profile_json=?').run(JSON.stringify({os:'linux',workspaces:[{project_id:'build'}],
    tags:['cpu','rustc','arch:x86_64'],last_heartbeat_ms:baseline}));
  const files=[['main.rs',Buffer.from('fn main(){}').toString('base64')]],digest=sha(JSON.stringify(files));
  const req={project_id:'build',affinity:'pin_local_only',target_kind:'direct_node',pinned_node_id:node_id,
    requires_approval:true,retry_on_disconnect:false,max_retries:0,resource_leases:[],depends_on:[],timeout_secs:600,
    required_os:'linux',required_tags:['rustc','arch:x86_64','cpu','orch:capacity:100:0:1:1'],payload:{kind:'build_test',
      command:'rustc',args:[`orch-src-${digest}/main.rs`,`-Cincremental=orch-inc-${digest}`,'-O','-o','build-'+'3'.repeat(32)],env:{}}};
  db.prepare("INSERT INTO tasks(task_id,state,record_json,created_at_ms) VALUES(?,'awaiting_approval',?,?)").run(task,JSON.stringify({req}),Date.now());
  const identity=sha('fixture agent'),agent={token,identity,lease:Date.now()+600000};
  const job={task,files,digest,approved:true,cents:null,baseline,identity,deadline:Date.now()+230000};
  const wake=async()=>{
    await call('resident_poll',agent,false);
    assert.equal((await call('schedule',job)).state,'waiting');
    return (await call('resident_poll',agent,false)).frame;
  };
  const tick=async demand=>{db.exec('UPDATE orch_demand SET due=0 WHERE finished IS NULL');await demand.tick();};
  return {call,db,hub,storage,job,agent,wake,tick};
}

test('resident builds require device proof, explicit approval, exact payload, live lease and pinned offline baseline',async t=>{
  const {call,db,job,agent}=await demandFixture(t);
  await call('schedule',job,true,409);
  await call('resident_poll',{...agent,token:'orch_node_'+'b'.repeat(48)},false,403);
  await call('resident_poll',{...agent,lease:Date.now()-1},false,400);
  await call('resident_poll',agent,false);
  await call('schedule',{...job,approved:false},true,400);
  await call('schedule',{...job,token},false,403);
  await call('schedule',{...job,digest:'4'.repeat(64)},true,400);
  for(const override of [{baseline:job.baseline-1},{identity:sha('other')},{cents:100},{deadline:Date.now()-1}])
    await call('schedule',{...job,...override},true,409);
  db.exec(`UPDATE tasks SET record_json=json_set(record_json,'$.req.payload.command','bash')`);
  await call('schedule',job,true,409);
  assert.equal(db.prepare('SELECT count(*) n FROM orch_returns').get().n,0);
});

test('business preflight serializes concurrent producers without creating a task or permanent lock',async t=>{
  const {call,db,job,agent}=await demandFixture(t);
  await call('resident_poll',agent,false);
  const {task,...binding}=job;
  db.exec("UPDATE tasks SET state='cancelled'");
  const {reservation}=await call('build_preflight',binding);
  assert.ok(reservation);
  await call('build_preflight',binding,true,409);
  db.exec('UPDATE orch_build_slots SET expires=0');
  const next=await call('build_preflight',binding);
  assert.notEqual(next.reservation,reservation);
  db.exec("UPDATE tasks SET state='awaiting_approval'");
  const saved=db.prepare('SELECT nonce FROM orch_build_slots').get().nonce;
  db.prepare('UPDATE orch_build_slots SET nonce=?').run(next.reservation);
  await call('schedule',{...job,...next},true,409);
  db.prepare('UPDATE orch_build_slots SET nonce=?').run(saved);
  await call('schedule',{...job,reservation},true,409);
  await call('schedule',job,true,409);
  assert.equal((await call('schedule',{...job,...next})).task,task);
  assert.equal(db.prepare('SELECT count(*) n FROM orch_build_slots').get().n,0);
});

test('scheduled invocations opt in separately, survive Hub recreation and claim once before cutoff',async t=>{
  const {call,db,storage,job,agent}=await demandFixture(t);
  const scheduled={...job,route:'scheduled',deadline:Date.now()+420000};
  await call('schedule',scheduled,true,409);
  await call('scheduled_poll',{...agent,token:'orch_node_'+'b'.repeat(48)},false,403);
  await call('scheduled_poll',{...agent,lease:Date.now()+200000},false,409);
  assert.equal((await call('scheduled_poll',agent,false)).frame,null);
  const [device]=await call('status');
  assert.equal(device.resident,null);assert.equal(device.scheduled,job.identity);
  await call('schedule',job,true,409);
  for(const override of [{identity:sha('other')},{deadline:agent.lease},{deadline:Date.now()+120000},{baseline:job.baseline-1}])
    await call('schedule',{...scheduled,...override},true,409);
  assert.equal((await call('schedule',scheduled)).state,'rendezvous');
  assert.equal((await call('resident_poll',agent,false)).frame,null);
  assert.equal((await call('scheduled_poll',{...agent,identity:sha('other')},false)).frame,null);
  const restarted=new CloudControl(storage,{},workspace);
  await storage.setAlarm(scheduled.deadline-240000);
  const response=await restarted.handle(new Request('https://fixture.invalid/v1/cloud-control',{method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'scheduled_poll',node_id,...agent})}),false);
  assert.equal(response.status,200);
  const {frame}=await response.json();
  assert.equal(frame.heartbeat,job.baseline);assert.equal(await storage.getAlarm(),frame.expires);
  assert.equal((await call('scheduled_poll',agent,false)).frame,null);
  const issued=await call('schedule',scheduled);
  assert.equal(issued.state,'issued');assert.ok(issued.deadline<=Date.now()+240000);
  await call('schedule',{...scheduled,route:'resident',deadline:issued.deadline},true,409);
  db.prepare('UPDATE nodes SET token_sha256=?').run(sha('other'));
  assert.equal((await call('status'))[0].scheduled,null);
  await call('scheduled_poll',agent,false,403);
});

test('no invocation or changed price never starts a scheduled build; timeout cancels and clears source',async t=>{
  const {call,db,storage,job,agent,tick}=await demandFixture(t);
  await call('scheduled_poll',agent,false);
  await call('schedule',{...job,route:'scheduled',deadline:Date.now()+420000});
  await call('price',{cents:100,minutes:20});
  assert.equal((await call('scheduled_poll',agent,false)).frame,null);
  db.exec('DELETE FROM orch_prices');
  db.prepare('UPDATE orch_demand SET deadline=?').run(Date.now()+239000);
  assert.equal((await call('scheduled_poll',agent,false)).frame,null);
  const restarted=new CloudControl(storage,{},workspace,async(id,approve)=>{
    assert.equal(id,job.task);assert.equal(approve,false);
    db.exec("UPDATE tasks SET state='cancelled'");return new Response();
  });
  await tick(restarted.demand);
  assert.equal((await call('demand_status',{task:job.task})).reason,'scheduled_poll_timeout');
  assert.equal(db.prepare('SELECT files FROM orch_demand').get().files,null);
  assert.equal(db.prepare('SELECT state FROM tasks').get().state,'cancelled');
  assert.equal((await call('scheduled_poll',agent,false)).frame,null);
});

test('lost or forged ACK, DO recreation and duplicated requests never replay a resume',async t=>{
  const {call,db,storage,job,agent,wake,tick}=await demandFixture(t);
  const frame=await wake();
  assert.equal(frame.heartbeat,job.baseline);
  assert.equal((await call('schedule',job)).state,'issued');
  await call('schedule',{...job,deadline:job.deadline-1},true,409);
  const receipt={...frame,ok:true,launcherHash:sha('launcher')};
  await call('resident_ack',{...agent,receipt:{...receipt,nonce:crypto.randomUUID()}},false,409);
  await call('resident_exit',{...agent,nonce:frame.nonce},false,409);
  const restarted=new CloudControl(storage,{},workspace,async(id,approve)=>{
    assert.equal(id,job.task);assert.equal(approve,false);
    db.exec("UPDATE tasks SET state='cancelled'");return new Response();
  });
  assert.equal((await restarted.demand.resident({...agent,node_id,action:'resident_poll'},Date.now()).json()).frame,null);
  db.exec('UPDATE orch_demand SET until_ms=0');
  await tick(restarted.demand);
  assert.equal((await call('demand_status',{task:job.task})).reason,'delivery_unconfirmed');
  assert.equal((await call('resident_poll',agent,false)).frame,null);
  assert.equal(db.prepare('SELECT count(*) n FROM orch_returns').get().n,0);
  assert.equal(db.prepare('SELECT files FROM orch_demand').get().files,null);
});

test('credential change and wrong launcher stop dispatch before staging; earlier alarms are preserved',async t=>{
  const {call,db,hub,storage,job,agent,wake,tick}=await demandFixture(t);
  const frame=await wake(),receipt={...frame,ok:true,launcherHash:sha('original')};
  const earlier=Date.now()+100;
  await storage.setAlarm(earlier);
  await call('resident_ack',{...agent,receipt},false);
  assert.equal(await storage.getAlarm(),earlier);
  await call('resident_ack',{...agent,receipt},false,409);
  db.exec('UPDATE nodes SET online=1');
  await call('poll',{token,mode:'active',sync:2,session:'a'.repeat(32)},false);
  hub.demand.approve=async(id,approve)=>{assert.equal(approve,false);return new Response();};
  await tick(hub.demand);
  assert.equal((await call('demand_status',{task:job.task})).reason,'launcher_changed');
  assert.equal(db.prepare('SELECT count(*) n FROM orch_projects').get().n,0);
  db.exec("UPDATE nodes SET token_sha256='rotated'");
  assert.equal((await call('status'))[0].resident,null);
  await call('resident_poll',agent,false,403);
});

test('scheduler verifies stored bytes and exactly one trusted start before releasing the device',async t=>{
  const {db,hub,job}=await demandFixture(t);
  db.exec('CREATE TABLE task_events(task_id TEXT,stream TEXT,message TEXT)');
  const event=db.prepare("INSERT INTO task_events VALUES(?,'system',?)");
  const data=Buffer.alloc(393217,99),meta={size:data.length,hash:sha(data),parts:2};
  const verify=()=>hub.demand.verified(job.task,node_id,meta);
  db.prepare("INSERT INTO orch_returns(task,node,name,expires) VALUES(?,?,'bin',?)").run(job.task,node_id,job.deadline);
  const part=db.prepare('INSERT OR REPLACE INTO orch_return_parts VALUES(?,?,?)');
  part.run(job.task,0,data.subarray(0,-1).toString('base64'));
  event.run(job.task,`Started on node '${node_id}'`);
  assert.equal(await verify(),false);
  part.run(job.task,1,'ZA==');
  assert.equal(await verify(),false);
  part.run(job.task,1,'Yw==');
  assert.equal(await verify(),true);
  event.run(job.task,`Started on node '${node_id}'`);
  assert.equal(await verify(),false);
});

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
  // Either async device digest can finish first. Exactly one claim must win.
  const results=await Promise.all([1,2].map(()=>call('restore',candidate,false,'race')));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,410]);
  assert.equal(results.find(r=>r.status===200).body.restored,true);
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
  await call('warm',{},true,409);assert.equal(count,0);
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
  assert.equal((await call('status'))[0].outputs[0].state,'pending');
  await call('part',part,false,409);
  db.exec(`UPDATE tasks SET state='succeeded',assigned_node_id='${node_id}'`);
  await call('part',{...part,idx:1},false,400);
  await call('part',{...part,size:17*1024*1024},false,400);
  await call('part',part,false);
  const info=(await call('status'))[0].outputs[0];
  assert.equal(info.state,'ready');assert.equal(info.hash,part.hash);assert.ok(!('data' in info));
  await call('part',part,false,409);
  await call('read',{task,token},false,403);
  assert.equal((await call('read',{task,idx:0})).data,part.data);
  db.exec('UPDATE orch_returns SET expires=0');hub.expire();
  await call('read',{task},true,410);
  assert.equal(db.prepare('SELECT count(*) AS n FROM orch_return_parts').get().n,0);
});

test('Cargo return requires extended launcher and exact frozen bin argv, never a client path',async t=>{
  const {call,db}=fixture(t),session='a'.repeat(32),task='t',poll={token,mode:'active',session,sync:2};
  const dir='orch-out-'+session;
  const args=['build','--frozen','--manifest-path','orch-src-'+sha('src')+'/Cargo.toml','--target-dir',dir,'--bin','demo','--release'];
  const add=args=>db.prepare(`INSERT OR REPLACE INTO tasks VALUES('t','succeeded',?,0,0,?)`).run(node_id,
    JSON.stringify({req:{requires_approval:true,pinned_node_id:node_id,project_id:'build',payload:{kind:'build_test',command:'cargo',args}}}));
  add(args);await call('poll',poll,false);await call('collect',{task},true,400);
  await call('poll',{...poll,extended:true},false);
  for(const bad of [args.with(7,'../../x'),args.with(5,'target'),args.with(1,'--locked'),[...args,'--config','a'],args.with(3,'A/Cargo.toml')]) {
    add(bad);await call('collect',{task},true,400);
  }
  add(args);await call('collect',{task,name:'private'});
  assert.equal((await call('poll',{...poll,extended:true},false)).output.name,dir+'/release/demo');
  assert.equal((await call('status'))[0].outputs[0].name,'demo');
});

test('large projects store verified chunks under tenant staging keys, expire access and fence concurrent rotation',async t=>{
  const objects=new Map(),session='d'.repeat(32),poll={token,mode:'active',session,sync:2,extended:true};
  let afterRead=()=>{},afterWrite=()=>{};
  const bucket={async put(key,data){objects.set(key,data);afterWrite();return {size:data.length};},
    async get(key){const data=objects.get(key);afterRead();return data && {size:data.length,arrayBuffer:async()=>data.buffer};}};
  const {call,db}=fixture(t,{SNAPSHOT_BUCKET:bucket});db.exec('UPDATE nodes SET online=1');
  const bytes=Buffer.alloc(131072,65),hash=sha(bytes),blocks=[[hash,bytes.toString('base64')]];
  const files=[['main.rs',Array(1024).fill(hash)]],format=2,digest=sha(JSON.stringify({format,files}));
  const upload={session,large:true,blocks},job={format,digest,files,session,large:true};
  const read={token,session,digest,hashes:[hash]};
  await call('poll',{...poll,extended:false},false);await call('project_put',upload,true,409);
  await call('poll',poll,false);await call('project_put',upload);
  const key=`orch-staging/compute/${workspace}/${node_id}/${session}/${hash}`;
  assert.deepEqual([...objects.keys()],[key]);assert.equal(db.prepare('SELECT data FROM orch_blocks').get().data,'');
  await call('stage',{...job,large:false},true,400);
  await call('stage',job);assert.deepEqual((await call('project_read',read,false)).blocks,blocks);
  objects.get(key)[0]++;await call('project_read',read,false,409);objects.get(key)[0]--;
  afterRead=()=>db.exec('UPDATE orch_projects SET expires=0');await call('project_read',read,false,409);
  db.exec('DELETE FROM orch_blocks');afterWrite=()=>db.exec('DELETE FROM orch_launchers');
  await call('project_put',upload,true,409);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orch_blocks').get().n,0);
});

test('GiB manifests require stream capability and enforce expanded size, downgrade and V2 fences',async t=>{
  const session='d'.repeat(32),poll={token,mode:'active',session,sync:2,extended:true};
  const {call,db}=fixture(t,{SNAPSHOT_BUCKET:{put:async()=>({})}});db.exec('UPDATE nodes SET online=1');
  const data=Buffer.alloc(262144,65),hash=sha(data),blocks=[[hash,data.toString('base64')]];
  const packet={session,large:true,format:3,blocks};
  const job=(files,format=3)=>({session,large:true,files,format,digest:sha(JSON.stringify({format,files}))});
  await call('poll',poll,false);await call('project_put',packet,true,409);
  await call('poll',{...poll,stream:true},false);
  assert.equal((await call('status'))[0].stream,true);
  await call('project_put',{...packet,format:2},true,400);
  await call('project_put',packet);
  const full=[['main.rs',Array(4096).fill(hash)]];
  await call('stage',job([...full,['z.rs',[hash]]]),true,400);
  await call('stage',job([['main.rs',[hash]]],2),true,400);
  await call('stage',job(full));
  assert.equal((await call('poll',{...poll,stream:true},false)).project.format,3);
  assert.equal((await call('poll',poll,false)).project,undefined);
  assert.equal((await call('project_status',{session,digest:job(full).digest})).state,'failed');
  assert.equal((await call('status'))[0].stream,false);
});

test('price estimates preserve unknown, reject non-owner and invalid numeric values',async t=>{
  const {call}=fixture(t);
  await call('price',{token,cents:0,minutes:0},false,403);
  for(const cents of ['0',-1,1.5,1000001]) await call('price',{cents,minutes:null},true,400);
  await call('price',{cents:0,minutes:null});
  const [row]=await call('status');assert.equal(row.cents,0);assert.equal(row.minutes,null);assert.ok(row.priced>0);
});

test('sync v2 resumes only verified session blocks and only serves a pending manifest to its node',async t=>{
  const {call,db,hub}=fixture(t),session='a'.repeat(32),poll={session,token,mode:'active',sync:2};
  db.exec('UPDATE nodes SET online=1');
  const part=bytes=>[sha(bytes),bytes.toString('base64')];
  const first=part(Buffer.alloc(131072,65)),last=part(Buffer.from('tail')),unused=part(Buffer.from('private'));
  const hashes=[first[0],last[0]],files=[['src/main.rs',hashes]],format=2;
  const digest=sha(JSON.stringify({format,files})),job={format,session,digest,files},read={session,token,digest,hashes};
  await call('poll',{...poll,sync:1},false);
  await call('project_put',{session,blocks:[first]},true,409);
  await call('poll',poll,false);
  assert.equal((await call('status'))[0].sync,2);
  await call('project_put',{session,token,blocks:[first]},false,403);
  await call('project_put',{session,blocks:[[first[0],last[1]]]},true,400);
  await call('project_put',{session,blocks:[first,last]},true,400);
  assert.deepEqual((await call('project_missing',{session,hashes})).missing,hashes);
  for(let i=0;i<2;i++) await call('project_put',{session,blocks:[first]});
  assert.deepEqual((await call('project_missing',{session,hashes})).missing,[last[0]]);
  await call('stage',job,true,409);
  await call('project_put',{session,blocks:[last,unused]});
  for(const invalid of [[['../x.rs',hashes]],[['x.rs',hashes.slice().reverse()]],[['x.rs',Array(64).fill(first[0])],['y.rs',[last[0]]]]])
    await call('stage',{...job,files:invalid,digest:sha(JSON.stringify({format,files:invalid}))},true,400);
  await call('project_read',read,false,409);
  await call('stage',job);await call('stage',job);
  assert.deepEqual((await call('poll',poll,false)).project,{format,files,digest});
  await call('project_read',{...read,hashes:[unused[0]]},false,409);
  await call('project_read',{...read,session:'b'.repeat(32)},false,409);
  assert.deepEqual((await call('project_read',read,false)).blocks,[first]);
  await call('project_ack',{session,digest,result:'ready',token},false);
  await call('project_read',read,false,409);
  assert.deepEqual((await call('project_missing',{session,hashes})).missing,[]);
  db.exec('UPDATE orch_blocks SET expires=0');hub.expire();
  assert.deepEqual((await call('project_missing',{session,hashes})).missing,hashes);
  await call('project_put',{session,blocks:[last]});
  await call('poll',{...poll,session:'c'.repeat(32)},false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM orch_blocks').get().n,0);
});

test('project transfer is scoped to an active launcher, single-flight, expiring and receipt-only on ack',async t=>{
  const {call,db,hub}=fixture(t);
  const session='1'.repeat(32),other='2'.repeat(32),poll={session,mode:'active',token};
  const pack=files=>({session,files,digest:sha(JSON.stringify(files))});
  const job=pack([['src/main.rs','YWJj']]),ref={session,digest:job.digest};
  await call('stage',job,true,409);
  db.exec('UPDATE nodes SET online=1');await call('poll',poll,false);
  await call('stage',{...job,token},false,403);
  await call('stage',{...job,session:other},true,409);
  await call('stage',{...job,digest:'0'.repeat(64)},true,400);
  for(const path of ['../../main.rs','x\\y.rs','target/x.rs','.cargo/config.rs','node.json','/var/x.rs','a/./b.rs'])
    await call('stage',pack([[path,'YQ==']]),true,400);
  for(const files of [[['x.rs','AA==']],[['x.rs','/w==']],[['x.rs','YQ=='],['x.rs','YQ==']],
    [['x.rs',Buffer.alloc(262145,65).toString('base64')]]]) await call('stage',pack(files),true,400);
  await call('stage',job);await call('stage',job);
  await call('sleep',{},true,409);
  await call('stage',pack([['b.rs','YQ==']]),true,409);
  assert.deepEqual((await call('poll',poll,false)).project,{files:job.files,digest:job.digest});
  assert.deepEqual(await call('project_status',ref),{state:'pending',digest:job.digest});
  await call('project_ack',{...ref,session:other,token,result:'ready'},false,409);
  for(let i=0;i<2;i++) await call('project_ack',{...ref,token,result:'ready'},false);
  assert.equal(db.prepare('SELECT files FROM orch_projects').get().files,null);
  assert.equal((await call('project_status',ref)).state,'ready');
  await call('stage',job);assert.equal((await call('poll',{...poll,session:other},false)).project,undefined);
  await call('project_status',ref,true,409);
  await call('stage',{...job,session:other});db.exec('UPDATE orch_projects SET expires=1');hub.expire();
  assert.equal(db.prepare('SELECT count(*) AS n FROM orch_projects').get().n,0);
  await call('sleep');await call('stage',{...job,session:other},true,409);
});
