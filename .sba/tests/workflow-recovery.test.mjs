// In-memory Miniflare only. The SQL fault injector lives exclusively in the
// test entry module; the packaged Worker has no test routes or fault flags.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

const harness=`
import {HubCoordinatorDo} from './index.js';
export default {fetch(req,env){
  const ns=env.TEST_HUB;
  return ns.get(ns.idFromName('local')).fetch(req);
}};
export class Fixture {
  constructor(ctx,env){this.sql=ctx.storage.sql;this.hub=new HubCoordinatorDo(ctx,env);}
  async fetch(req){
    switch(new URL(req.url).pathname){
      case '/fault/edge':
        this.sql.exec("CREATE TRIGGER stop_edge BEFORE INSERT ON task_deps BEGIN SELECT RAISE(ABORT,'edge'); END");
        break;
      case '/fault/dispatch':
        this.sql.exec("DROP TRIGGER stop_edge");
        this.sql.exec("CREATE TRIGGER stop_dispatch BEFORE UPDATE ON tasks WHEN NEW.state='dispatched' BEGIN SELECT RAISE(ABORT,'delivery'); END");
        break;
      case '/fault/clear':this.sql.exec("DROP TRIGGER stop_dispatch");break;
      case '/fault/child':
        this.sql.exec("CREATE TRIGGER stop_child BEFORE UPDATE ON tasks WHEN json_extract(OLD.record_json,'$.req.parent_task_id') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture child'); END");
        break;
      case '/fault/resume':this.sql.exec("DROP TRIGGER stop_child");break;
      case '/sweep':await this.hub.alarm();break;
      case '/counts':return Response.json(['tasks','task_events','task_deps','workflow_submissions'].map(
        table=>this.sql.exec('SELECT count(*) AS n FROM '+table).one().n));
      case '/invalid-stamps':return Response.json(this.sql.exec("SELECT json_type(record_json,'$.updated_at_ms') AS kind "+
        "FROM tasks WHERE state='cancelled' AND (json_type(record_json,'$.updated_at_ms') IS NOT 'integer' "+
        "OR json_extract(record_json,'$.updated_at_ms')<>updated_at_ms)").toArray());
      default:return this.hub.fetch(req);
    }
    return new Response('ok');
  }
  alarm(){return this.hub.alarm();}
  webSocketMessage(ws,message){return this.hub.webSocketMessage(ws,message);}
  webSocketClose(ws,code,reason,clean){return this.hub.webSocketClose(ws,code,reason,clean);}
  webSocketError(ws,error){return this.hub.webSocketError(ws,error);}
}`;

test('SQLite abort before acceptance vs interrupted routing on an already connected node',async()=>{
  const dir=fileURLToPath(new URL('../../apps/orch-cf-worker/build/',import.meta.url));
  const admin=randomUUID();
  const mf=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:0,compatibilityDate:'2025-04-01',modulesRoot:dir,
    modules:[{type:'ESModule',path:join(dir,'test-entry.mjs'),contents:harness},
      {type:'ESModule',path:join(dir,'index.js')},{type:'CompiledWasm',path:join(dir,'index_bg.wasm')}],
    durableObjects:{TEST_HUB:{className:'Fixture',useSQLite:true}},
    bindings:{ORCH_MASTER_SECRET:randomUUID(),ORCH_ADMIN_TOKEN:admin},
    outboundService:async()=>new Response(null,{status:403}),
  }));
  const call=(path,body)=>mf.dispatchFetch('http://127.0.0.1/'+path,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined});
  const control=async path=>assert.equal((await call(path)).status,200);
  const key='bf'.repeat(16);
  const payload={kind:'build_test',command:'fixture-only',args:[],env:{}};
  const graph={action:'submit',key,workflow:{workflow_name:'lost dispatch',steps:[
    {step_key:'root',task:{title:'root',payload}},
    {step_key:'after',after_steps:['root'],task:{title:'child',requires_approval:true,payload}},
  ]}};
  const submit=body=>call('v1/workflow-submissions',body);
  const lookup=async()=> (await (await submit({action:'lookup',key})).json()).workflow;
  let socket;
  try {
    const profile={node_id:'fixture',display_name:'fixture',os:'windows',tags:[],agents:[],apps:[],workspaces:[],
      lan:{lan_segment_id:'local',local_ips:[]},metrics:{cpu_usage_pct:1,free_mem_mib:1000,free_disk_gib:10,
        active_tasks:0,max_concurrency:1},online:false,last_heartbeat_ms:0};
    const {pairing_code}=await (await call('v1/pairing/codes',{label:'fixture',ttl_secs:60})).json();
    const {node_token}=await (await call('v1/pairing/complete',{pairing_code,profile})).json();
    const response=await mf.dispatchFetch('http://127.0.0.1/v1/nodes/ws',{headers:{Upgrade:'websocket'}});
    assert.equal(response.status,101);
    socket=response.webSocket;
    const hello=Promise.withResolvers(),delivery=Promise.withResolvers(),frames=[];
    const cancelled=Promise.withResolvers(),controls=[];
    socket.addEventListener('message',e=>{
      const frame=JSON.parse(e.data);
      if(frame.type==='welcome') hello.resolve();
      if(frame.type==='dispatch_task') {frames.push(frame.task.task_id);delivery.resolve();}
      if(frame.type==='cancel_task') {controls.push(frame.task_id);cancelled.resolve();}
    });
    socket.accept();
    const deadline=()=>AbortSignal.timeout(8000);
    const within=(p,s=deadline())=>Promise.race([p,new Promise((_,reject)=>s.addEventListener('abort',()=>reject(s.reason)))]);
    socket.send(JSON.stringify({type:'authenticate',attempt_version:1,node_id:profile.node_id,node_token,profile}));
    await within(hello.promise);
    await control('fault/edge');
    assert.equal((await submit(graph)).status,503);
    assert.deepEqual(await (await call('counts')).json(),[0,0,0,0]);
    assert.equal((await submit({action:'lookup',key})).status,404);
    await control('fault/dispatch');
    assert.equal((await submit(graph)).status,503);
    const original=await lookup();
    assert.deepEqual(original.tasks.map(t=>t.state),['queued','blocked_by_dependencies']);
    assert.equal((await submit(graph)).status,200);
    assert.deepEqual(frames,[]);
    await control('fault/clear');
    await control('sweep');
    const restored=await lookup();
    assert.deepEqual(restored.step_task_ids,original.step_task_ids);
    assert.deepEqual(restored.tasks.map(t=>t.state),['dispatched','blocked_by_dependencies']);
    await within(delivery.promise);
    await control('sweep');
    assert.equal((await submit(graph)).status,200);
    assert.deepEqual(frames,[original.step_task_ids.root]);
    const parent=original.step_task_ids.root;
    const child=await (await call('v1/tasks',{title:'child',parent_task_id:parent,requires_approval:true,payload})).json();
    assert.equal(child.state,'awaiting_approval');
    const cancel=()=>call('v1/tasks/'+parent+'/cancel',{});
    const state=async id=>{
      const response=await call('v1/tasks/'+id);
      assert.equal(response.status,200,'task readable after control');
      return (await response.json()).state;
    };
    await control('fault/child');
    const failure=await cancel();
    assert.equal(await state(parent),'dispatched');
    assert.equal(await state(child.task_id),'awaiting_approval');
    assert.deepEqual(controls,[]);
    assert.equal(failure.status,503);
    assert.ok(!(await failure.text()).includes('fixture child'));
    await control('fault/resume');
    assert.equal((await (await cancel()).json()).cancelled,true);
    await within(cancelled.promise);
    assert.deepEqual(await (await call('invalid-stamps')).json(),[]);
    assert.equal(await state(child.task_id),'cancelled');
    assert.equal(await state(original.step_task_ids.after),'cancelled');
    assert.equal((await (await cancel()).json()).cancelled,false);
    assert.deepEqual(controls,[parent]);
  } finally {socket?.close();await mf.dispose();}
});
