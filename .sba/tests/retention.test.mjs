// Only this in-memory fixture can inspect the alarm, advance persisted deadlines
// or interrupt a DELETE. Use the actual AccountHub entry and release WASM.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

const harness=`
import {AccountHub} from './account/workspace.mjs';
export default {fetch(req,env){
  const ns=env.TEST_HUB;
  return ns.get(ns.idFromName('idle')).fetch(req);
}};
export class Fixture {
  constructor(ctx,env){
    this.ctx=ctx;this.env=env;this.hub=new AccountHub(ctx,env);
  }
  async fetch(req){
    const storage=this.ctx.storage,sql=storage.sql;
    switch(new URL(req.url).pathname){
      case '/state':return Response.json({alarm:await storage.getAlarm(),now:Date.now(),
        counts:['pairing_codes','lease_audit','mcp_clients'].map(
          t=>sql.exec('SELECT count(*) AS n FROM '+t).one().n)});
      case '/sweep':
        await storage.deleteAlarm();
        await this.hub.alarm();
        break;
      case '/restore':
        await storage.deleteAlarm();
        this.hub=new AccountHub(this.ctx,this.env);
        break;
      case '/backlog':
        sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<260) "+
          "INSERT INTO pairing_codes SELECT 'old'||n,'fixture',1 FROM seq");
        sql.exec("INSERT INTO lease_audit SELECT code,'fixture',null,'[]',2,1 FROM pairing_codes WHERE expires_at_ms=1");
        sql.exec("INSERT INTO mcp_clients VALUES('old',1,'{}')");
        break;
      case '/fault':
        sql.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON pairing_codes BEGIN SELECT RAISE(ABORT,'fixture'); END");
        break;
      case '/clear':sql.exec("DROP TRIGGER stop_delete");break;
      case '/fault-cascade':
        sql.exec("CREATE TRIGGER stop_child BEFORE UPDATE ON tasks WHEN OLD.state='blocked_by_dependencies' "+
          "BEGIN SELECT RAISE(ABORT,'fixture cascade'); END");
        break;
      case '/clear-cascade':sql.exec("DROP TRIGGER stop_child");break;
      case '/near':
        sql.exec("INSERT INTO pairing_codes VALUES ('near','',?)",Date.now()+1000);
        break;
      case '/expire':
        sql.exec('UPDATE pairing_codes SET expires_at_ms=1');
        sql.exec('UPDATE lease_audit SET created_at_ms=1');
        sql.exec('UPDATE mcp_clients SET expires_at_ms=1');
        break;
      default:return this.hub.fetch(req);
    }
    return new Response('ok');
  }
  async alarm(){
    await this.hub.alarm();
    await fetch('https://fixture.invalid/alarm-done');
  }
}`;

test('idle AccountHub retains only live rows and never delays a nearer repair',async t=>{
  const dir=fileURLToPath(new URL('../../apps/orch-cf-worker/',import.meta.url));
  const fired=Promise.withResolvers();
  const js=(name,contents)=>({type:'ESModule',path:join(dir,name),contents});
  const mf=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:0,compatibilityDate:'2025-04-01',modulesRoot:dir,
    modules:[js('test-entry.mjs',harness),js('build/worker/shim.mjs',"export {HubCoordinatorDo} from '../index.js'"),
      js('build/index.js'),{type:'CompiledWasm',path:join(dir,'build/index_bg.wasm')},
      ...['workspace','workspace-binding','identity','catalog-sync','enrollment','bounded-body','loom-registry','loom-outputs','naccount-bridge','cloud-join','cloud-control','cloud-demand','cloud-providers','cloud-recovery','cloud-projects','remote-probe']
        .map(n=>js('account/'+n+'.mjs'))],
    durableObjects:{TEST_HUB:{className:'Fixture',useSQLite:true}},
    bindings:{ORCH_MASTER_SECRET:randomUUID()},outboundService:async req=>{
      if(req.url!=='https://fixture.invalid/alarm-done') return new Response(null,{status:403});
      fired.resolve();
      return new Response(null,{status:204});
    },
  }));
  t.after(()=>mf.dispose());
  const call=async(path,body,expected=200)=>{
    const res=await mf.dispatchFetch('http://127.0.0.1/'+path,{
      method:body?'POST':'GET',headers:{'X-Orch-Owner':'verified','Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined});
    assert.equal(res.status,expected,path);
    return expected<400 && (body || path==='state')?res.json():res.text();
  };
  const due=async(seconds,counts)=>{
    const {alarm,now,counts:actual}=await call('state');
    assert.deepEqual(actual,counts);
    if(seconds===null) assert.equal(alarm,null);
    else assert.ok(alarm>now+(seconds-5)*1000 && alarm<=now+seconds*1000+100,
      'expected alarm in '+seconds+'s; got '+(alarm===null?'none':(alarm-now)+'ms'));
    return alarm;
  };
  await due(null,[0,0,0]);
  // Exercise the real WASM SQL driver, not just a host-side SQLite stand-in.
  const resource=await call('v1/builds',{action:'add',provider:'muse_vm',name:'isolated',environment:'fixture'});
  const probe=await call('v1/builds',{action:'probe',id:resource.id});
  assert.equal(probe.state,'handoff');
  const handoff=await call('v1/builds',{action:'inspect',id:probe.id});
  assert.match(handoff.script,/^python3 -I/);
  await call('restore');
  const inventory=JSON.parse(await call('v1/builds'));
  assert.equal(inventory.resources[0].accepting_requests,false);
  assert.equal(inventory.resources[0].current_job,probe.id);
  assert.equal((await call('v1/builds',{action:'cancel',id:probe.id})).state,'cancel_pending');
  assert.equal((await call('v1/builds',{action:'confirm_stopped',id:probe.id})).state,'cancelled');
  const standalone=await call('v1/builds',{action:'add',provider:'antigravity_remote',name:'standalone',environment:'outside-of-project'});
  const item=JSON.parse(await call('v1/builds')).resources.find(r=>r.id===standalone.id);
  assert.equal(item.probe_only,true);
  assert.equal(item.accepting_requests,false);
  await due(null,[0,0,0]);
  const lease={provider:'generic_o_auth',scopes:['read'],task_id:'fixture',ttl_secs:60};
  await call('v1/accounts',{account_id:'fixture',provider:lease.provider,label:'fixture',scopes:['read'],
    priority:1,quota_limit:2,secret_payload:'fixture'},201);
  await call('v1/accounts/lease',lease);
  await due(7*86400,[0,1,0]);
  await call('expire');await call('sweep');
  await due(null,[0,0,0]);
  const mcp=await call('mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'accounts_acquire_lease',arguments:lease}});
  assert.equal(mcp.result?.isError,false);
  await due(7*86400,[0,1,0]);
  await call('v1/mcp/tokens',{label:'fixture',scopes:['tasks_read'],ttl_secs:600},201);
  await due(600,[0,1,1]);
  await call('v1/pairing/codes',{label:'fixture',ttl_secs:1});
  const first=await due(60,[1,1,1]);
  await call('v1/pairing/codes',{label:'later',ttl_secs:86400});
  assert.equal((await call('state')).alarm,first);
  await call('backlog');await call('fault');await call('sweep');
  await due(60,[262,5,1]);
  await call('clear');await call('sweep');
  await due(10,[6,1,1]);
  await call('sweep');
  await due(60,[2,1,1]);
  await call('restore');
  await due(60,[2,1,1]);
  const payload={kind:'build_test',command:'fixture-only',args:[],env:{}};
  const graph=await call('v1/workflows',{workflow_name:'idle',steps:[
    {step_key:'first',task:{title:'first',requires_approval:true,payload}},
    {step_key:'second',after_steps:['first'],task:{title:'second',payload}},
  ]},201);
  await call('fault-cascade');
  const failure=await call('v1/tasks/'+graph.step_task_ids.first+'/approve',{approved:false},503);
  assert.ok(failure.includes('task update uncertain') && !failure.includes('fixture cascade'));
  await due(30,[2,1,1]);
  const states=async()=>Object.fromEntries(await Promise.all(
    Object.entries(graph.step_task_ids).map(async([name,id])=>{
      const task=await mf.dispatchFetch('http://127.0.0.1/v1/tasks/'+id,{headers:{'X-Orch-Owner':'verified'}});
      assert.equal(task.status,200);
      return [name,(await task.json()).state];
    })));
  assert.deepEqual(await states(),{first:'cancelled',second:'blocked_by_dependencies'});
  await call('clear-cascade');
  await call('expire');await call('fault');await call('sweep');
  assert.deepEqual(await states(),{first:'cancelled',second:'cancelled'});
  await due(60,[2,0,0]);
  await call('clear');await call('sweep');
  await due(null,[0,0,0]);
  await call('v1/mcp/tokens',{label:'max',scopes:['tasks_read'],ttl_secs:30*86400},201);
  await due(30*86400,[0,0,1]);
  // Schedule a real local alarm, then make no requests until workerd reports
  // completion. The synthetic row shortens the test, not the public TTL.
  await call('expire');await call('near');await call('sweep');
  const timeout=AbortSignal.timeout(15000);
  await Promise.race([fired.promise,new Promise((_,reject)=>
    timeout.addEventListener('abort',()=>reject(timeout.reason)))]);
  await due(null,[0,0,0]);
});
