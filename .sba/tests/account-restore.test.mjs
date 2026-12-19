// Only disposable workerd state produced here. Never load a provider account,
// an existing backup or a path from the invoking environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {constants,copyFileSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {localFixture,LocalUser} from './account-fixture.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const snapshot='/v1/snapshots/snapshots/project/latest.bundle.json';
const post=body=>({method:'POST',body});
const lease={provider:'generic_o_auth',scopes:['read'],task_id:'fixture',ttl_secs:60};
async function ok(res,expected=200) {
  assert.equal(res.status,expected,new URL(res.url).pathname);
  return res.json();
}

// Reject links at every level. Do not copy browser grants, authorization codes,
// cache state or the legacy HubCoordinatorDo namespace into any recovery slot.
function inventory(dir) {
  const rows=[];
  function collect(path,depth) {
    const stat=lstatSync(path);
    assert.ok(!stat.isSymbolicLink() && realpathSync(path)===path && depth<10);
    if(stat.isDirectory()) {
      for(const entry of readdirSync(path).sort()) collect(join(path,entry),depth+1);
      return;
    }
    assert.ok(stat.isFile() && stat.nlink===1 && stat.size<=8*1024*1024 && rows.length<100);
    const name=relative(dir,path).split(sep).join('/');
    if(/^v3\/(do\/orch-account-local-AccountHub|r2)\//.test(name))
      rows.push({name,sha256:hash(readFileSync(path))});
  }
  collect(dir,0);
  assert.ok(rows.some(r=>r.name.startsWith('v3/do/')) && rows.some(r=>r.name.startsWith('v3/r2/')),
    'missing expected persistent AccountHub or R2 namespace: '+readdirSync(dir,{recursive:true})
      .filter(f=>!f.includes('BrowserGrant')).map(f=>f.replace(/[0-9a-f]{24,}/g,'ID')).join(', '));
  return rows;
}

function materialize(src,dst,pin) {
  assert.deepEqual(inventory(src),pin.rows);
  mkdirSync(dst);
  for(const {name} of pin.rows) {
    const dest=join(dst,name);
    mkdirSync(dirname(dest),{recursive:true});
    copyFileSync(join(src,name),dest,constants.COPYFILE_EXCL);
  }
  assert.deepEqual(inventory(dst),pin.rows);
}

// Negative fixtures are separate copies; never mutate the original or backup.
function simulateFault(copy,workspace,slot) {
  const file=join(copy,'v3','do','orch-account-local-AccountHub',workspace+'.sqlite');
  assert.equal(realpathSync(file),file);
  const db=new DatabaseSync(file);
  try {
    if(slot==='missing-tasks') db.exec('DROP TABLE tasks');
    else if(slot==='missing-reviews') db.exec('DROP TABLE task_failure_reviews');
    else if(slot==='missing-clients') db.exec('DROP TABLE mcp_clients');
    else if(slot==='missing-submissions') db.exec('DROP TABLE task_submissions');
    else if(slot==='missing-key') db.exec('DELETE FROM task_submissions');
    else if(slot==='missing-task-target') db.exec("DELETE FROM tasks WHERE task_id IN (SELECT task_id FROM task_submissions WHERE length(submission_key)=64)");
    else if(slot==='missing-valid-key') db.exec("UPDATE task_submissions SET submission_key=upper(submission_key)||'Z' WHERE length(submission_key)=64");
    else if(slot==='missing-valid-workflow-key') db.exec("UPDATE workflow_submissions SET submission_key=submission_key||char(0) WHERE length(submission_key)=64");
    else if(slot==='missing-workflows') db.exec('DROP TABLE workflow_submissions');
    else if(slot==='missing-graph') db.exec('DELETE FROM workflow_submissions');
    else if(slot==='missing-step') db.exec("DELETE FROM tasks WHERE task_id GLOB 'task_w*' AND state='blocked_by_dependencies'");
    else if(slot==='missing-edge') db.exec("DELETE FROM task_deps WHERE downstream_task_id GLOB 'task_w*'");
    else if(slot==='missing-acl') db.exec('DROP TABLE orch_loom_catalog_access');
    else if(slot==='orphan') {
      // Interruption after owner fencing but before the last in-flight task
      // transitioned. Neither a live socket nor an alarm exists.
      db.exec(`UPDATE tasks SET state='dispatched',assigned_node_id='lost',
        record_json=json_set(record_json,'$.state','dispatched','$.assigned_node_id','lost',
          '$.req.requires_approval',json('false'),'$.req.retry_on_disconnect',json('false')) WHERE task_id GLOB 'task_s*'`);
    } else if(slot==='interrupted-dag') {
      // Upstream failure committed before its downstream transition. No
      // active tasks, nodes or alarms remain to drive another transition.
      db.exec(`UPDATE tasks SET state='failed',record_json=json_set(record_json,'$.state','failed') WHERE task_id GLOB 'task_s*';
        INSERT INTO task_deps SELECT task_id,'downstream' FROM task_submissions WHERE length(submission_key)=32;
        INSERT INTO tasks(task_id,state,record_json,created_at_ms,updated_at_ms)
          SELECT 'downstream','blocked_by_dependencies',
            json_set(record_json,'$.state','blocked_by_dependencies','$.task_id','downstream',
              '$.req.depends_on',json_array(task_id)),created_at_ms,updated_at_ms FROM tasks
              WHERE task_id IN (SELECT task_id FROM task_submissions WHERE length(submission_key)=32);`);
    } else if(slot.startsWith('legacy')) db.exec('DROP TABLE orch_workspace_binding');
    else assert.fail('unknown fault');
  }
  finally {db.close();}
}

function misroute(src,dst,pin) {
  assert.deepEqual(inventory(src),pin.rows);
  mkdirSync(dst);
  let copied=0;
  for(const {name} of pin.rows) {
    if(!name.startsWith('v3/do/') || !name.includes('/'+pin.workspace+'.sqlite')) continue;
    const path=join(dst,name.replace(pin.workspace,pin.other));
    mkdirSync(dirname(path),{recursive:true});
    copyFileSync(join(src,name),path,constants.COPYFILE_EXCL);
    copied++;
  }
  assert.ok(copied);
}

async function unavailable(user,id) {
  const statuses=[];
  for(const [path,opts] of [['/v1/tasks/'+id],['/v1/looms'],[snapshot],['/v1/accounts/lease',post(lease)]]) {
    const res=await user.call(path,opts);
    statuses.push(res.status);
    await res.body?.cancel();
  }
  return statuses;
}

async function submit(machine,workspace,client,name,args) {
  const rpc=await ok(await machine.call('/w/'+workspace+'/mcp',{
    ...post({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
    headers:{Authorization:'Bearer '+client.mcp_token}}));
  assert.equal(rpc.result?.isError,false);
  return JSON.parse(rpc.result.content[0].text);
}

async function seed(fixture) {
  const a=new LocalUser(fixture.origin),b=new LocalUser(fixture.origin);
  await a.login('A');await b.login('B');
  const machine=new LocalUser(fixture.origin);
  const device=await ok(await machine.call('/v1/loom/enroll',post(fixture.enrollment.issue('A'))));
  assert.equal(device.workspace,a.account.workspace);
  const cmd={action:'submit',key:randomBytes(16).toString('hex'),task:{title:'restore point',project_id:'project',
    requires_approval:true,payload:{kind:'build_test',command:'test',args:[],env:{}}}};
  const {task}=await ok(await a.call('/v1/task-submissions',post(cmd)),201);
  const dag={action:'submit',key:cmd.key,workflow:{workflow_name:'恢复检查',steps:[
    {step_key:'later',after_steps:['first'],task:cmd.task},
    {step_key:'first',task:cmd.task}
  ]}};
  const {workflow}=await ok(await a.call('/v1/workflow-submissions',post(dag)),201);
  const payload=randomBytes(64).toString('hex');
  await ok(await a.call('/v1/accounts',post({account_id:'fixture',provider:lease.provider,
    label:'synthetic only',scopes:['read'],priority:1,quota_limit:2,secret_payload:payload})),201);
  await ok(await a.call('/v1/accounts/lease',post(lease)));
  const bytes=randomBytes(512).toString('base64');
  await ok(await a.call(snapshot,{method:'PUT',body:bytes}));
  assert.equal((await b.call(snapshot)).status,404);
  const issue=async()=>ok(await a.call('/v1/mcp/tokens',post({label:'restore',scopes:['tasks_read','tasks_write'],ttl_secs:600})),201);
  const active=await issue(),revoked=await issue();
  const scoped=await submit(machine,a.account.workspace,active,'tasks_submit',cmd);
  const graph=await submit(machine,a.account.workspace,active,'workflows_submit',dag);
  assert.ok(scoped.created && graph.created);
  assert.notEqual(scoped.task.task_id,task.task_id);
  assert.notEqual(graph.workflow.workflow_id,workflow.workflow_id);
  assert.equal((await ok(await a.call('/v1/mcp/tokens/'+revoked.token_id,{method:'DELETE'}))).revoked,true);
  return {a,workspace:a.account.workspace,other:b.account.workspace,task,cmd,dag,workflow,objectHash:hash(bytes),active,revoked,scoped,graph};
}

test('quiesced AccountHub and R2 restore reopens real WASM ciphertext in the original workspace',async t=>{
  const f=await localFixture(4899,{rehearsal:true});
  try {
    const {a,workspace,other,task,cmd,dag,workflow,objectHash,active,revoked,scoped,graph:scopedGraph}=await seed(f);
    const started=performance.now();
    const dir=await f.stop(),src=join(dir,'source'),backup=join(dir,'backup');
    const configHash=()=>hash(readFileSync(join(dir,'wrangler.json')));
    const pin={workspace,other,config:configHash(),taskId:task.task_id,objectHash,rows:inventory(src)};
    assert.ok(pin.rows.some(r=>r.name.endsWith('/'+workspace+'.sqlite')));
    assert.ok(!pin.rows.some(r=>r.name.includes('BrowserGrant')));
    const manifest=join(dir,'manifest.json'),digest=hash(JSON.stringify(pin));
    writeFileSync(manifest,JSON.stringify(pin),{flag:'wx'});
    materialize(src,backup,pin);
    const restore=async slot=>{
      assert.equal(hash(readFileSync(manifest)),digest);
      assert.equal(configHash(),pin.config);
      const copy=join(dir,slot);
      const swapped=slot.endsWith('wrong-workspace');
      if(swapped) misroute(backup,copy,pin);
      else if(slot==='empty') mkdirSync(copy);
      else materialize(backup,copy,pin);
      if(slot.startsWith('legacy') || slot.startsWith('missing-') || ['orphan','interrupted-dag'].includes(slot))
        simulateFault(copy,swapped?other:workspace,slot);
      await f.start(slot);
      const owner=new LocalUser(f.origin);
      assert.equal((await owner.login(swapped?'B':'A')).workspace,swapped?pin.other:pin.workspace);
      return owner;
    };
    const owner=await restore('restored');
    assert.equal((await a.call('/v1/tasks')).status,401,'do not restore browser grants');
    assert.deepEqual(await ok(await owner.call('/v1/tasks/'+pin.taskId)),task);
    assert.deepEqual(await ok(await owner.call('/v1/task-submissions',post(cmd))),{key:cmd.key,created:false,task});
    assert.deepEqual(await ok(await owner.call('/v1/workflow-submissions',post(dag))),{key:cmd.key,created:false,workflow});
    assert.deepEqual((await ok(await owner.call('/v1/mcp/tokens'))).map(c=>c.token_id),[active.token_id]);
    const machine=new LocalUser(f.origin);
    const probe=async client=>ok(await machine.call('/w/'+workspace+'/mcp',{
      ...post({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),headers:{Authorization:'Bearer '+client.mcp_token}}));
    const tools=(await probe(active)).result.tools;
    for(const [name,args,receipt] of [['tasks_submit',cmd,scoped],['workflows_submit',dag,scopedGraph]]) {
      assert.ok(tools.some(t=>t.name===name));
      for(const body of [args,{action:'lookup',key:args.key}]) {
        assert.deepEqual(await submit(machine,workspace,active,name,body),{...receipt,created:false});
      }
    }
    assert.equal((await probe(revoked)).error.code,-32003);
    const object=await owner.call(snapshot);
    assert.equal(object.status,200);
    assert.equal(hash(await object.text()),pin.objectHash);
    const quota=async user=>(await ok(await user.call('/v1/accounts')))[0].quota_used;
    assert.equal(await quota(owner),1);
    assert.equal((await ok(await owner.call('/v1/accounts/lease',post(lease)))).account_id,'fixture');
    assert.equal(await quota(owner),2);
    assert.equal((await owner.call('/v1/accounts/lease',post(lease))).status,422);
    const outsider=new LocalUser(f.origin);
    assert.equal((await outsider.login('B')).workspace,other);
    assert.equal((await outsider.call('/v1/tasks/'+pin.taskId)).status,404);
    assert.equal((await outsider.call(snapshot)).status,404);
    assert.deepEqual(await ok(await outsider.call('/v1/accounts')),[]);
    t.diagnostic('local stop through verified reopen: '+Math.round(performance.now()-started)+' ms');
    await ok(await owner.call(snapshot,{method:'PUT',body:'second recovery point'}));
    await f.stop();
    // Same workspace and key, different object generation. A matching HMAC
    // alone is insufficient; the independent baseline rejects mixed copies.
    const later=join(dir,'restored'),second=inventory(later);
    const mixed=join(dir,'mixed');
    mkdirSync(mixed);
    for(const [from,rows,prefix] of [[backup,pin.rows,'v3/do/'],[later,second,'v3/r2/']]) {
      for(const row of rows.filter(r=>r.name.startsWith(prefix))) {
        const to=join(mixed,row.name);
        mkdirSync(dirname(to),{recursive:true});
        copyFileSync(join(from,row.name),to,constants.COPYFILE_EXCL);
      }
    }
    assert.throws(()=>materialize(mixed,join(dir,'rejected'),pin),assert.AssertionError);
    const reopened=await restore('reopen');
    assert.deepEqual(await ok(await reopened.call('/v1/tasks/'+pin.taskId)),task);
    assert.deepEqual(await ok(await reopened.call('/v1/task-submissions',post(cmd))),{key:cmd.key,created:false,task});
    await ok(await reopened.call('/v1/tasks/'+workflow.step_task_ids.first+'/approve',post({approved:false})));
    const replay=await ok(await reopened.call('/v1/workflow-submissions',post(dag)));
    assert.equal(replay.created,false);
    assert.deepEqual(replay.workflow.step_task_ids,workflow.step_task_ids);
    assert.deepEqual(replay.workflow.tasks.map(t=>t.state),['cancelled','cancelled']);
    assert.equal((await ok(await reopened.call('/v1/looms'))).looms.length,1);
    await f.stop();
    for(const slot of ['wrong-key','wrong-workspace','empty','legacy-unverified','missing-tasks','missing-reviews','missing-acl','missing-clients',
      'missing-submissions','missing-key','missing-workflows','missing-graph','missing-step','missing-edge',
      'missing-task-target','missing-valid-key','missing-valid-workflow-key',
      'normal-wrong-key','normal-wrong-workspace','legacy','legacy-wrong-key','legacy-wrong-workspace']) {
      assert.deepEqual(await unavailable(await restore(slot),pin.taskId),Array(4).fill(503),slot);
      await f.stop();
      if(slot.startsWith('legacy')) {
        const id=slot.endsWith('wrong-workspace')?other:workspace;
        const db=new DatabaseSync(join(dir,slot,'v3','do','orch-account-local-AccountHub',id+'.sqlite'),{readOnly:true});
        try {
          assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='orch_workspace_binding'").get(),undefined);
          assert.equal(db.prepare("SELECT task_id FROM tasks WHERE task_id=?").get(pin.taskId).task_id,pin.taskId);
        } finally {db.close();}
      }
    }
    const orphan=await restore('orphan');
    const recovered=await ok(await orphan.call('/v1/tasks/'+pin.taskId));
    assert.equal(recovered.state,'failed');
    assert.match(recovered.summary,/outcome unknown/);
    assert.equal(recovered.retry_count,0);
    await f.stop();
    const graph=await restore('interrupted-dag');
    const downstream=await ok(await graph.call('/v1/tasks/downstream'));
    assert.equal(downstream.state,'cancelled');
    assert.ok(downstream.summary.includes(pin.taskId));
    await f.stop();
    assert.deepEqual(inventory(src),pin.rows);
    assert.deepEqual(inventory(backup),pin.rows);
    assert.throws(()=>materialize(backup,src,pin),{code:'EEXIST'});
    writeFileSync(join(backup,pin.rows[0].name),'damaged');
    assert.throws(()=>materialize(backup,join(dir,'damaged'),pin),assert.AssertionError);
  } finally {await f.close();}
});
