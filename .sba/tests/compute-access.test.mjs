import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserGrant,grant,realm,authRoute} from '../../apps/orch-cf-worker/account/session.mjs';
import {computeRoute} from '../../apps/orch-cf-worker/account/compute-access.mjs';
import {random,digest} from '../../apps/orch-cf-worker/account/identity.mjs';
import {cloudBusiness} from '../../apps/orch-compute/cloud-build.mjs';

async function fixture(rememberSecs=0) {
  const cfg={origin:'https://fixture.invalid',client:'orch',issuer:'fixture',redirect:'/auth/callback'};
  const store=new Map(),env={BROWSER_GRANT:{idFromName:x=>x,idFromString:x=>x,get(id){
    if(!store.has(id)) {
      let row;
      let serial=Promise.resolve();
      const storage={transaction:fn=>{const run=serial.then(()=>fn(storage));serial=run.catch(()=>{});return run;},get:k=>k==='grant'?structuredClone(row):undefined,put:(_,v)=>{row=structuredClone(v);},
        setAlarm(){},deleteAll(){row=undefined;}};
      const obj=new BrowserGrant({storage},env);store.set(id,{fetch:(url,opts)=>obj.fetch(new Request(url,opts)),alarm:()=>obj.alarm(),record:()=>structuredClone(row)});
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
  return {headers,offer,login,call,id,forwarded,web,parent:store.get('session:'+sid),proof,until,code,store,env,workspace,
    exchange:()=>call('exchange',{proof,until,remember_secs:rememberSecs}),logout:()=>web('logout')};
}

test('one-day trial seals the unused grant, binds owner and rejects new charges, replay and CLI exchange',async()=>{
  const f=await fixture(86400),now=Date.now();
  const plan={proof:f.proof,until:f.until,workspace:f.workspace,identity:'b'.repeat(64),approved:true,
    node_id:`orch-cloud-muse_vm-${'c'.repeat(32)}-default`,baseline:now-60000,cents:null,times:[now+50000,now+3600000]};
  assert.equal((await f.call('authorize',f.offer,f.headers)).status,200);
  for(const delta of [{cents:1},{command:'sh'},{approved:false},{times:[now-1]},{times:[]},{times:[now+50000,now+50001]},
    {times:[now+86400000]},{times:Array.from({length:6},(_,i)=>now+60000+i*2000000)}]) {
    assert.equal((await f.call('cloud-trials',{...plan,...delta})).status,403);
  }
  assert.equal((await f.call('cloud-trials',{...plan,workspace:'e'.repeat(64)})).status,409);
  const race=await Promise.all([f.call('cloud-trials',plan),f.call('cloud-trials',plan)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const result=await race.find(r=>r.ok).json();
  assert.equal(result.code,f.code);assert.equal(result.state,'armed');
  const obj=f.store.get('compute:'+f.code),row=obj.record();
  assert.equal(row.expires,result.until+7*86400000);assert.equal(JSON.stringify(row).includes(plan.proof),false);
  assert.equal(row.data.key,undefined);assert.equal(row.data.refreshKey,undefined);
  assert.notEqual((await f.exchange()).status,200);
  const request=(action,workspace)=>grant(f.env,'compute',f.code,'trial/'+action,{workspace,realm:row.data.realm});
  assert.equal(await request('status','f'.repeat(64)),null);
  assert.equal((await request('stop',f.workspace)).state,'stopped');
  await obj.alarm();assert.equal(obj.record().trial.state,'stopped');
  const existing=await fixture(86400);await existing.login(false);
  assert.equal((await existing.call('cloud-trials',{...plan,proof:existing.proof,until:existing.until})).status,409);
});

test('trial alarm stops on parent revocation and cannot replay a lost submission',async()=>{
  const {trialAlarm}=await import('../../apps/orch-cf-worker/account/cloud-trial.mjs');
  for(const revoked of [true,false]) {
    const cfg={client:'orch',issuer:'https://auth.aiaimimi.com',redirect:'https://fixture.invalid/auth/callback'};
    const workspace='a'.repeat(64),now=Date.now(),node_id=`orch-cloud-muse_vm-${'c'.repeat(32)}-default`;
    let row={data:{parent:'parent',workspace,realm:realm(cfg)},expires:now+8*86400000,trial:{workspace,node_id,
      identity:'b'.repeat(64),cents:null,until:now+86400000,revision:0,baseline:now-30000,state:'armed',due:now-1,events:[]}};
    const storage={get:()=>structuredClone(row),put:(_,v)=>{row=structuredClone(v);},setAlarm(){},transaction:fn=>fn(storage)};
    let writes=0;
    const env={ORCH_APP_ORIGIN:'https://fixture.invalid',NACCOUNT_CLIENT_ID:'orch',ORCH_MASTER_SECRET:'fixture-secret',
      BROWSER_GRANT:{idFromString:x=>x,get:()=>({fetch:()=>Response.json(revoked?null:workspace)})},
      ACCOUNT_HUB:{idFromString:x=>x,get:()=>({fetch:(url,init)=>{
        if(url.endsWith('/v1/cloud-control')) return Response.json({reservation:crypto.randomUUID()});
        assert.ok(url.endsWith('/v1/task-submissions'));assert.equal(JSON.parse(init.body).key,row.trial.events[0].key);
        writes++;throw Error('lost submission');
      }})}};
    if(revoked) await trialAlarm(storage,env,storage.get());
    else {
      await assert.rejects(trialAlarm(storage,env,storage.get()),/lost submission/);
      assert.equal(row.trial.state,'issuing');row.trial.due=Date.now()-1;
      await trialAlarm(storage,env,storage.get());
    }
    assert.equal(row.trial.state,'blocked');assert.equal(row.trial.reason,revoked?'parent_revoked':'submission_unconfirmed');
    assert.equal(writes,revoked?0:1);
  }
});

test('a cloud consumer renews with a dedicated grant only, deduplicates rotation and never retries a lost write',async()=>{
  const {call,login,logout}=await fixture(86400),auth=await login(false);
  const origin='https://fixture.invalid',workspace='a'.repeat(64),identity='b'.repeat(64);
  const node_id=`orch-cloud-muse_vm-${'c'.repeat(32)}-default`,paths=[];
  const config={origin,workspace,refreshToken:auth.refreshToken};
  assert.throws(()=>cloudBusiness({...config,token:auth.token}),/invalid/);
  assert.throws(()=>cloudBusiness({...config,origin:'http://fixture.invalid'}),/invalid/);
  const send=async(url,init)=>{
    assert.ok(url.startsWith(origin+'/auth/compute/'));
    const path=url.slice((origin+'/auth/compute/').length);paths.push(path);
    assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');
    assert.equal(init.headers.Authorization.startsWith('Bearer orch_refresh_'),path==='refresh');
    if(path==='v1/nodes') return Response.json([{node_id,online:false,last_heartbeat_ms:Date.now()-60000}]);
    if(path==='v1/cloud-control') return Response.json([{id:node_id,mode:'offline',scheduled:identity,cents:null}]);
    if(path==='v1/cloud-builds') throw Error('lost response');
    return call(path,init.body?JSON.parse(init.body):null,init.headers);
  };
  const business=cloudBusiness(config,send);
  const [a,b]=await Promise.all([business.inspect(node_id,identity),business.inspect(node_id,identity)]);
  assert.equal(a.route,'scheduled');assert.equal(b.route,'scheduled');
  const v={node_id,identity,route:'scheduled',approved:true,cents:null,deadline:Date.now()+360000,key:'a'.repeat(32),files:[]};
  await assert.rejects(business.submit({...v,cents:0}),/device unavailable/);
  await assert.rejects(business.submit(v),/lost response/);
  assert.equal(paths.filter(p=>p==='v1/cloud-builds').length,1);
  assert.equal(paths.filter(p=>p==='refresh').length,1);
  await logout();
  await assert.rejects(business.inspect(node_id,identity),/401/);
  await assert.rejects(cloudBusiness(config,send).inspect(node_id,identity),/401/);
});

test('cloud build cannot inject commands, wake vendors, extend the grant or use direct workspace access',async()=>{
  for(const direct of [false,true]) {
    const {call,login,forwarded}=await fixture(),auth=await login(direct);
    const plan={approved:true,key:'a'.repeat(32),route:'scheduled',deadline:Date.now()+360000};
    for(const override of [{approved:false},{key:'1'},{command:'sh'},{action:'wake'},{route:'wake'},{deadline:auth.expires+1},
      {callback:'https://fixture.invalid'},...(direct?[{}]:[])])
      assert.equal((await call('v1/cloud-builds',{...plan,...override},auth)).status,403);
    assert.equal((await call('v1/cloud-control',{action:'build_preflight'},auth)).status,403);
    assert.deepEqual(forwarded,[]);
  }
});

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
