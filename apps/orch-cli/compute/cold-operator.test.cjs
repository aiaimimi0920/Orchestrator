'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const {fork}=require('node:child_process');
const {mkdtemp,realpath,readdir,readFile,rm,mkdir}=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {sha}=require('./io.cjs');
const {runCold,binding}=require('./cold-operator.cjs');
const {createColdService}=require('./cold-service.cjs');

const token=()=>'orch_cold_'+randomBytes(32).toString('base64url');
const target=binding({origin:'http://127.0.0.1:4898',workspace:'1'.repeat(64),provider:'muse_vm',
  node_id:'orch-cloud-muse_vm-'+'2'.repeat(32)+'-build',instance:'fixed-instance'});
const stopped={instance:target.instance,state:'paused',revision:'r1',startCents:3,operation:'old'};
function startBody({state,revision,startCents}=stopped) {
  return {target,state,revision,startCents,key:sha(JSON.stringify([target,state,revision]))};
}
async function post(endpoint,secret,body=startBody(),key=body.key) {
  const response=await fetch(endpoint+'/v1/cold/start',{method:'POST',body:JSON.stringify(body),
    headers:{authorization:'Bearer '+secret,'Content-Type':'application/json','Idempotency-Key':key}});
  return [response.status,await response.json()];
}
async function serve(t,handler) {
  const server=createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});return 'http://127.0.0.1:'+server.address().port;
}
async function fixture(t) {
  const root=resolve(__dirname,'../../..');
  const base=join(root,'target','cold-tests');
  await mkdir(base,{recursive:true});assert.equal(await realpath(base),join(await realpath(root),'target','cold-tests'));
  const journal=await mkdtemp(join(base,'test-'));
  t.after(async()=>{assert.equal(await realpath(journal),journal);await rm(journal,{recursive:true});});
  const secret=token(),policy={...target,tokenHash:sha(secret),maxStarts:1,maxStartCents:3,expires:Date.now()+300000,journal};
  const live={...stopped,extra:'secret'},calls=[];
  const driver={async inspect(){return live;},async start(t,opts){calls.push(opts);return {instance:t.instance,accepted:true,operation:'new',extra:'secret'};}};
  const endpoint=await serve(t,createColdService(policy,driver));
  const grant={...target,endpoint,version:1,token:secret,expires:policy.expires,maxStartCents:policy.maxStartCents};
  const invoke=(patch={},options={status:true},transport=target)=>runCold(transport,target.node_id,JSON.stringify({...grant,...patch}),options);
  return {secret,policy,live,calls,driver,endpoint,invoke};
}

test('operator binding rejects scope, expiry, insecure endpoints and ambiguous options before dispatch',async t=>{
  const {invoke,endpoint,calls}=await fixture(t);
  for(const patch of [{version:0},{token:'wrong'},{expires:Date.now()},{maxStartCents:0.5},{workspace:'2'.repeat(64)},
    {provider:'codex_cloud'},{node_id:'other'},{origin:'https://hub.example'},{endpoint:endpoint+'/path'},
    {endpoint:'http://service.example'},{endpoint:target.origin},{endpoint:'https://user@service.example'}]) await assert.rejects(invoke(patch));
  await assert.rejects(invoke({},{auto:true,status:true}));
  await assert.rejects(invoke({},{status:true},{...target,lifecycle:target.node_id+'-other'}),/不匹配/);
  const result=await invoke();assert.equal(result.observedOnly,true);assert.equal(result.operationHash,sha('old'));
  assert.equal(result.instanceHash,sha(target.instance));assert.equal(result.state,'paused');assert.equal(calls.length,0);
});

test('gateway rejects altered request, expired permit, quote drift, wrong VM and stale generation',async t=>{
  const {invoke,policy,driver,live,endpoint,secret,calls}=await fixture(t),body=startBody();
  assert.deepEqual(await post(endpoint,token()),[403,{}]);
  const expired=await serve(t,createColdService({...policy,expires:Date.now()},driver));
  assert.deepEqual(await post(expired,secret),[403,{}]);
  for(const patch of [{target:{...target,instance:'replacement'}},{target:{...target,workspace:'a'.repeat(64)}},
    {url:'https://other.example'},{key:'0'.repeat(64)},{startCents:4},{startCents:null},{state:'running'}]) {
    assert.deepEqual(await post(endpoint,secret,{...body,...patch}),[400,{}]);
  }
  assert.deepEqual(await post(endpoint,secret,body,'missing'),[400,{}]);
  for(const patch of [{startCents:2},{startCents:null},{state:'starting'},{revision:'r2'},{instance:'other'}]) {
    Object.assign(live,stopped,patch);assert.deepEqual(await post(endpoint,secret),[409,{}]);
  }
  await assert.rejects(invoke(),/勿重放/);assert.equal(calls.length,0);
  Object.assign(live,stopped);
  assert.deepEqual(await post(endpoint,secret),[200,{accepted:true,instance:target.instance,operation:'new'}]);
  assert.equal(calls[0].idempotencyKey,body.key);assert.equal(calls[0].startCents,3);
  live.revision='r2';assert.deepEqual(await post(endpoint,secret,startBody(live)),[409,{}]);assert.equal(calls.length,1);
});

test('two gateway processes and rotated grants cannot replay an ambiguous vendor start',async t=>{
  const {policy,endpoint,secret,driver,calls,invoke}=await fixture(t);
  driver.start=async()=>{calls.push(1);throw Error('private detail');};
  const child=fork(join(__dirname,'cold-test-service.cjs'),[],{windowsHide:true});
  t.after(()=>{child.kill();});let childCalls=0;
  child.on('message',m=>{if(m==='start') childCalls++;});
  const ready=once(child,'message');child.send({...policy,maxStarts:2});const [remote]=await ready;
  const attempts=await Promise.all([post(endpoint,secret),post(remote,secret)]);
  assert.deepEqual(attempts,[[409,{}],[409,{}]]);
  assert.deepEqual(await post(remote,secret),[409,{}]);
  const fresh=token(),rotated=await serve(t,createColdService({...policy,tokenHash:sha(fresh)},driver));
  assert.deepEqual(await post(rotated,fresh),[409,{}]);
  assert.equal((await invoke()).observedOnly,true);assert.equal(calls.length+childCalls,1);
  for(const name of await readdir(policy.journal)) {
    assert.ok(!name.includes(secret) && !name.includes(target.instance));
    assert.equal(await readFile(join(policy.journal,name),'utf8'),startBody().key+'\n');
  }
});

test('read-only verification cannot follow redirects or accept unbounded or invalid JSON',async t=>{
  const {invoke}=await fixture(t);let followed=0;
  const sink=await serve(t,(_,res)=>{followed++;res.end();});
  for(const [code,body] of [[307,''],[200,JSON.stringify({...stopped,large:'x'.repeat(8200)})],[200,'bad'],[202,'{}']]) {
    const endpoint=await serve(t,(_,res)=>res.writeHead(code,{'content-type':'application/json',location:sink}).end(body));
    await assert.rejects(invoke({endpoint}),{message:'无法确认厂商状态，勿重放'});
  }
  assert.equal(followed,0);
});
