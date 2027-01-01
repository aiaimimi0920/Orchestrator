import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserGrant,grant,realm,authRoute} from '../../apps/orch-cf-worker/account/session.mjs';
import {computeRoute} from '../../apps/orch-cf-worker/account/compute-access.mjs';
import {random,digest} from '../../apps/orch-cf-worker/account/identity.mjs';

async function fixture(rememberSecs=0) {
  const cfg={origin:'https://fixture.invalid',client:'orch',issuer:'fixture',redirect:'/auth/callback'};
  const store=new Map(),env={BROWSER_GRANT:{idFromName:x=>x,idFromString:x=>x,get(id){
    if(!store.has(id)) {
      let row;
      let serial=Promise.resolve();
      const storage={transaction:fn=>{const run=serial.then(()=>fn(storage));serial=run.catch(()=>{});return run;},get:k=>k==='grant'?structuredClone(row):undefined,put:(_,v)=>{row=structuredClone(v);},
        setAlarm(){},deleteAll(){row=undefined;}};
      const obj=new BrowserGrant({storage});store.set(id,{fetch:(url,opts)=>obj.fetch(new Request(url,opts)),alarm:()=>obj.alarm(),record:()=>structuredClone(row)});
    }
    return store.get(id);
  }}};
  const workspace='a'.repeat(64),guard=random(),sid=random(),expires=Date.now()+1800000;
  await grant(env,'session',sid,'create',{expires,data:{workspace,guard,realm:realm(cfg),expires}});
  const proof=random(),until=Date.now()+300000,code=until+'.'+await digest(`orch-cli${rememberSecs?':'+rememberSecs:''}:${cfg.origin}:${until}:${proof}`);
  const submittedCode=rememberSecs?`renew.${rememberSecs}.${code}`:code;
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
  const offer={scope:'compute',code:submittedCode,remember_secs:rememberSecs};
  const login=async direct=>{
    const consent=await call('authorize',{...offer,direct},headers);
    assert.equal(consent.status,200);
    if(rememberSecs) assert.match(consent.headers.get('Set-Cookie'),/HttpOnly; SameSite=Lax; Max-Age=86400; Secure/);
    else assert.equal(consent.headers.get('Set-Cookie'),null);
    const r=await (await call('exchange',{proof,until,remember_secs:rememberSecs})).json();
    assert.ok(r.expires<=Date.now()+3600000 && r.workspace===workspace && !r.guard);
    return {Authorization:'Bearer '+r.token,token:r.token,expires:r.expires,refreshToken:r.refresh_token,refreshExpires:r.refresh_expires};
  };
  const web=path=>authRoute(new Request(cfg.origin+'/auth/'+path,{headers,method:path==='logout'?'POST':'GET'}),env,cfg);
  return {headers,offer,login,call,id,forwarded,web,parent:store.get('session:'+sid),proof,until,
    exchange:()=>call('exchange',{proof,until,remember_secs:rememberSecs}),logout:()=>web('logout')};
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

test('opt-in compute renewal rotates short credentials once and remains workspace/session bound',async()=>{
  const {call,login,logout,exchange}=await fixture(86400),auth=await login(false);
  assert.ok(auth.refreshToken && auth.refreshExpires>auth.expires);
  assert.equal((await exchange()).status,401);
  const previous=auth.refreshToken;
  const attempts=await Promise.all([1,2].map(()=>call('refresh',{}, {Authorization:'Bearer '+previous})));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,200]);
  const next=await Promise.all(attempts.map(r=>r.json()));
  assert.deepEqual(next.map(r=>r.refresh_count).sort(),[1,2]);
  for(const row of next) {
    assert.equal(row.workspace,'a'.repeat(64));assert.ok(row.expires<=Date.now()+3600000);
    assert.equal(row.refresh_expires,auth.refreshExpires);assert.equal(row.refresh_token,previous);
    assert.equal((await call('session',null,{Authorization:'Bearer '+row.token})).status,200);
  }
  const revoked=await call('logout',{}, {Authorization:'Bearer '+next[0].refresh_token});
  assert.equal(revoked.status,200);assert.equal((await revoked.json()).revoked,true);
  assert.equal((await call('refresh',{}, {Authorization:'Bearer '+next[0].refresh_token})).status,401);
  await logout();
});

test('renewal rejects an invalidated parent session before issuing a new access token',async()=>{
  const {call,login,logout}=await fixture(86400),auth=await login(false);
  await logout();
  assert.equal((await call('refresh',{}, {Authorization:'Bearer '+auth.refreshToken})).status,401);
});

test('realistic short login: only compute survives expiry, the original logout revokes it',async t=>{
  const start=Date.now();t.mock.timers.enable({apis:['Date'],now:start});
  const {login,web,call,parent,logout,headers,offer}=await fixture(86400);
  assert.equal((await call('authorize',{...offer,direct:true},headers)).status,403);
  assert.equal((await call('authorize',{...offer,remember_secs:604800},headers)).status,403);
  const auth=await login(false),refresh=()=>call('refresh',{},{Authorization:'Bearer '+auth.refreshToken});
  assert.equal(auth.refreshExpires,start+86400000);
  t.mock.timers.tick(1800001);await parent.alarm();
  assert.deepEqual(parent.record().data,{workspace:'a'.repeat(64)});
  assert.equal((await (await web('session')).json()).session,null);
  assert.equal((await call('authorize',offer,headers)).status,403);
  assert.equal((await call('session',null,auth)).status,200);
  t.mock.timers.tick(1800000);
  assert.equal((await call('session',null,auth)).status,401);
  const next=await (await refresh()).json();assert.equal(next.refresh_count,1);
  assert.equal((await call('session',null,auth)).status,401);
  const current={Authorization:'Bearer '+next.token};
  assert.equal((await call('session',null,current)).status,200);
  assert.equal((await logout()).status,200);
  assert.equal((await refresh()).status,401);assert.equal((await call('session',null,current)).status,401);
});

test('each access token keeps its own expiry; final refresh never exceeds the lease',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {login,call,parent}=await fixture(86400),auth=await login(false);
  const refresh=()=>call('refresh',{},{Authorization:'Bearer '+auth.refreshToken});
  t.mock.timers.tick(10000);const next=await (await refresh()).json();
  assert.equal((await (await call('session',null,auth)).json()).expires,auth.expires);
  t.mock.timers.tick(3590000);assert.equal((await call('session',null,auth)).status,401);
  assert.equal((await call('session',null,{Authorization:'Bearer '+next.token})).status,200);
  t.mock.timers.tick(86400000-3600000-1000);
  const last=await (await refresh()).json();assert.equal(last.expires,auth.refreshExpires);
  t.mock.timers.tick(1000);await parent.alarm();assert.equal(parent.record(),undefined);
  assert.equal((await refresh()).status,401);
  assert.equal((await call('session',null,{Authorization:'Bearer '+last.token})).status,401);
});

test('legacy short consent, exchange and access-only logout do not need refresh credentials',async()=>{
  const {headers,offer,call,proof,until}=await fixture();
  assert.equal((await call('authorize',{scope:'compute',code:offer.code},headers)).status,200);
  const result=await (await call('exchange',{proof,until})).json();
  assert.ok(result.token && !result.refresh_token && result.expires<=Date.now()+1800000);
  const auth={Authorization:'Bearer '+result.token};
  assert.equal((await call('logout',{},auth)).status,200);
  assert.equal((await call('session',null,auth)).status,401);
});
