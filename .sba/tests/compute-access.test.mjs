import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserGrant,grant,realm} from '../../apps/orch-cf-worker/account/session.mjs';
import {computeRoute} from '../../apps/orch-cf-worker/account/compute-access.mjs';
import {random,digest} from '../../apps/orch-cf-worker/account/identity.mjs';

async function fixture() {
  const cfg={origin:'https://fixture.invalid',client:'orch',issuer:'fixture',redirect:'/auth/callback'};
  const store=new Map(),env={BROWSER_GRANT:{idFromName:x=>x,idFromString:x=>x,get(id){
    if(!store.has(id)) {
      let row;
      const storage={transaction:fn=>fn(storage),get:()=>structuredClone(row),put:(_,v)=>{row=structuredClone(v);},
        setAlarm(){},deleteAll(){row=undefined;}};
      const obj=new BrowserGrant({storage});store.set(id,{fetch:(url,opts)=>obj.fetch(new Request(url,opts))});
    }
    return store.get(id);
  }}};
  const workspace='a'.repeat(64),guard=random(),sid=random(),expires=Date.now()+7200000;
  await grant(env,'session',sid,'create',{expires,data:{workspace,guard,realm:realm(cfg),expires}});
  const proof=random(),until=Date.now()+300000,code=until+'.'+await digest(`orch-cli:${cfg.origin}:${until}:${proof}`);
  const headers={Origin:cfg.origin,Cookie:'__Host-orch_session='+sid,'X-Orch-Session':guard};
  const id='task_s'+'b'.repeat(32),forwarded=[];
  const forward=async(req,owner,path)=>{
    assert.equal(owner,workspace);assert.ok(!req.headers.has('Authorization') && !req.headers.has('Cookie'));
    forwarded.push(path);
    if(path==='/v1/nodes') return Response.json([{node_id:'desktop',workspaces:[{project_id:'demo',root_path:'/private'}],online:true,last_heartbeat_ms:Date.now()}]);
    if(path==='/v1/task-submissions') return Response.json({created:true,task:{task_id:id}});
    throw Error('unexpected forwarding');
  };
  const call=(path,body,h={})=>computeRoute(new Request(cfg.origin+'/auth/compute/'+path,{method:body?'POST':'GET',
    headers:{'Content-Type':'application/json',...h},body:body?JSON.stringify(body):undefined}),env,cfg,forward);
  const offer={scope:'compute',code};
  const login=async direct=>{
    assert.equal((await call('authorize',{...offer,direct},headers)).status,200);
    const r=await (await call('exchange',{proof,until})).json();
    assert.ok(r.expires<=Date.now()+3600000 && r.workspace===workspace && !r.guard);
    return {Authorization:'Bearer '+r.token};
  };
  return {headers,offer,login,call,id,forwarded,logout:()=>grant(env,'session',sid,'clear')};
}

test('CLI denies mixed credentials, wrong origin, guard, duplicate codes and revoked parent',async()=>{
  const {headers,offer,call,login,logout}=await fixture();
  for(const bad of [{Origin:'https://other.invalid'},{'X-Orch-Session':'wrong'},{Authorization:'Bearer wrong'}])
    assert.equal((await call('authorize',offer,{...headers,...bad})).status,403);
  const auth=await login(false);
  assert.equal((await call('authorize',offer,headers)).status,409);
  assert.equal((await call('session',null,{...auth,...headers})).status,403);
  assert.deepEqual(await (await call('v1/nodes',null,auth)).json(),[]);
  await logout();assert.equal((await call('session',null,auth)).status,401);
});

test('opt-in direct workspaces never grant CLI approval over an existing checkout',async()=>{
  const {call,login,id,forwarded}=await fixture(),auth=await login(true);
  const task={title:'Cargo · demo',project_id:'demo',pinned_node_id:'desktop',affinity:'pin_local_only',requires_approval:true,
    timeout_secs:600,max_retries:0,retry_on_disconnect:false,payload:{kind:'build_test',command:'cargo',args:['build','--frozen'],env:{}}};
  const submit=t=>call('v1/task-submissions',{action:'submit',key:'1'.repeat(32),task:t},auth);
  for(const bad of [{requires_approval:false},{payload:{...task.payload,args:['run']}},{payload:{...task.payload,env:{X:'1'}}}])
    assert.equal((await submit({...task,...bad})).status,403);
  assert.deepEqual(forwarded,[]);
  const [node]=await (await call('v1/nodes',null,auth)).json();
  assert.deepEqual(node.workspaces,[{project_id:'demo'}]);
  assert.equal((await submit(task)).status,200);
  assert.equal((await call('v1/tasks/'+id+'/approve',{approved:true},auth)).status,403);
});
