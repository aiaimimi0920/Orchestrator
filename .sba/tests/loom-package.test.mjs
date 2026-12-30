import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign,verify,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {packageNode} from '../../scripts/loom-package.mjs';
import {receiveCatalog,receiveLocalPair,receiveOtterPair} from '../../apps/orch-cf-worker/account/catalog-sync.mjs';
import {loomIdForKey} from '../../apps/orch-cf-worker/account/identity.mjs';
import {LoomRegistry} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

test('single-file executor commits to platform, version, size and exact payload digest',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const binary=Buffer.from('executor');
  const m=packageNode(binary,'linux-aarch64','1.2.3',privateKey);
  const digest=createHash('sha256').update(binary).digest('hex');
  const data=['orch.loom-node.v1','linux-aarch64','1.2.3',binary.length,digest];
  const valid=x=>verify(null,Buffer.from(JSON.stringify(x)),publicKey,Buffer.from(m.signature,'base64'));
  assert.ok(valid(data));
  for(let i=0;i<data.length;i++) assert.equal(valid(data.with(i,data[i]+'1')),false);
  assert.deepEqual(Object.keys(m),['protocol','platform','version','size','sha256','signature']);
  for(const bad of ['../win','windows-x64','linux-aarch64/']) assert.throws(()=>packageNode(binary,bad,'1.2.3',privateKey));
  for(const bad of ['1.0.0-alpha','1.1','1.01.0','1.0.0+dev']) assert.throws(()=>packageNode(binary,m.platform,bad,privateKey));
  assert.throws(()=>packageNode(Buffer.alloc(0),m.platform,m.version,privateKey));
});

const computeEpoch=id=>createHash('sha256').update(id).digest('hex');
const invalidEpochs=[null,0,{},['b'.repeat(64)],'', 'A'.repeat(64),'a'.repeat(63),'a'.repeat(65),'g'.repeat(64)];

async function pairing(t,scope) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE pairing_codes(code TEXT PRIMARY KEY,label TEXT,expires_at_ms INTEGER);
    INSERT INTO pairing_codes VALUES('cloud:manual','loom',1)`);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32);
  const loomId=await loomIdForKey(key),workspace='a'.repeat(64),origin='https://orch.test';
  const local={hostId:'host',name:'Host',kind:'computer',isLocal:true,identityScope:'loom_installation',enabled:true,online:true,
    apps:[],connections:[{kind:'local',online:true,state:'active'}]};
  const child={hostId:'child',name:'Child',kind:'computer',isLocal:false,identityScope:'registry_record',enabled:true,online:true,computeEpoch:computeEpoch('first'),
    apps:[{appId:'otter',displayName:'Otter',connected:true,executionState:'idle'}],connections:[{kind:'device_session',online:true,state:'active'}]};
  const host=scope==='local'?local:child;
  const proof=(hostId=host.hostId,kind=scope,epoch=child.computeEpoch)=>{
    const body={bindingVersion:4,enrollmentGeneration:2,publicKey:key.toString('base64'),timestamp:Date.now(),nonce:randomBytes(32).toString('base64url')};
    const fields=[`loom.${kind}-pair.v1`,origin,workspace,loomId,4,2];
    if(kind==='otter') {
      body.hostId=hostId;fields.push(hostId);
      if(epoch!==null) {body.computeEpoch=epoch;fields.push(epoch);}
    }
    body.signature=sign(null,Buffer.from(JSON.stringify([...fields,body.timestamp,body.nonce])),privateKey).toString('base64');
    return body;
  };
  const body=proof(),target={id:scope,epoch:'current',host_id:host.hostId,loom_id:loomId,node_id:'orch-loom-'+'1'.repeat(64),
    binding_version:4,enrollment_generation:2,catalog_revision:3,available:true,compute_until:Date.now()+60000};
  const catalog={loomId,bindingVersion:4,enrollmentGeneration:2,catalogRevision:3,catalogState:'valid',hosts:[local,child]};
  const receipt={nodeId:target.node_id,pairingCode:'orch_loom_'+'2'.repeat(48),expiresAt:Date.now()+120000};
  const digest='cloud:'+createHash('sha256').update(`${receipt.nodeId}:${receipt.pairingCode}`).digest('hex');
  let issued=0;
  const ctx={workspace,internal:'test',storage:{sql:{exec(sql,...args){const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};}}},
    looms:{getResources:()=>Response.json(catalog)},
    hub:{async fetch(req){
      if(req.method==='GET') return Response.json({loom_targets:[{...target,host_id:scope==='local'?'child':'host',id:'other'},target]});
      assert.deepEqual(await req.json(),{action:'pair_loom',id:scope,epoch:'current'});
      issued++;db.prepare("INSERT INTO pairing_codes VALUES(?,'loom',?)").run(digest,receipt.expiresAt);
      return Response.json({node_id:target.node_id,pairing_code:receipt.pairingCode,expires_at_ms:receipt.expiresAt});
    }}};
  const receive=scope==='local'?receiveLocalPair:receiveOtterPair;
  const call=(extra={},live='4:2')=>receive(new Request(`${origin}/v1/looms/${loomId}/${scope}-pair`,{
    method:'POST',headers:{'Content-Type':'application/json','X-Orch-Live-Binding':live},body:JSON.stringify({...body,...extra}),
  }),ctx,loomId);
  const enroll=()=>{
    const registry=ctx.looms=new LoomRegistry({...ctx.storage,transactionSync:fn=>fn()});
    assert.equal(registry.enroll({loomId,label:'fixture',bindingVersion:4,enrollmentGeneration:2,lastEnrolledAt:Date.now()}).status,200);
    return registry;
  };
  const publish=(hosts=catalog.hosts,tamper,publishedAtMs=Date.now(),live='4:2')=>{
    const snapshot={protocol:'loom.domain_catalog.v1',loomId,catalogRevision:target.catalog_revision,publishedAtMs,hosts:structuredClone(hosts)};
    const signed=JSON.stringify(['loom.catalog.publish.v1',origin,workspace,loomId,4,2,snapshot]);
    const signature=sign(null,Buffer.from(signed),privateKey).toString('base64');
    tamper?.(snapshot);
    return receiveCatalog(new Request(`${origin}/v1/looms/${loomId}/publish`,{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({bindingVersion:4,enrollmentGeneration:2,publicKey:body.publicKey,catalog:snapshot,signature})}),ctx.looms,workspace,loomId,live);
  };
  const check=async r=>{
    assert.equal(r.status,200);assert.equal(r.headers.get('Cache-Control'),'no-store');
    assert.deepEqual(await r.json(),receipt);
    assert.deepEqual(db.prepare('SELECT code FROM pairing_codes ORDER BY code').all().map(r=>r.code),[`${digest}:${scope}`,'cloud:manual']);
    assert.equal((await call()).status,409);assert.equal(issued,1);
  };
  return {db,call,body,host,target,catalog,proof,ctx,check,enroll,publish};
}

test('live catalogs cap bounded clock lead at first receipt, retaining the signed replay identity',async t=>{
  const {catalog,enroll,publish}=await pairing(t,'otter');
  const registry=enroll(),{loomId,enrollmentGeneration}=catalog;
  assert.equal(registry.setAccess(loomId,enrollmentGeneration,true).status,200);
  const now=Date.now(),sent=now+28000;
  t.mock.method(Date,'now',()=>now);
  assert.equal((await publish(undefined,null,sent,null)).status,400);
  assert.equal((await publish(undefined,null,now+30001)).status,400);
  assert.equal((await publish(undefined,c=>c.publishedAtMs--,sent)).status,403);
  assert.equal((await publish(undefined,null,sent)).status,200);
  const read=()=>registry.getResources(loomId).json();
  assert.equal((await read()).publishedAtMs,now);
  Date.now.mock.mockImplementation(()=>now+40000);
  assert.equal((await publish(undefined,null,sent)).status,200);
  assert.equal((await publish(undefined,null,sent-1)).status,409);
  assert.equal((await read()).publishedAtMs,now);
});

test('installation proof only pairs the current local host, once, against a live binding',async t=>{
  const {call,body,host,target,check}=await pairing(t,'local');
  assert.equal((await call({hostId:'child'})).status,400);
  assert.equal((await call({computeEpoch:computeEpoch('first')})).status,400);
  assert.equal((await call({},'4:3')).status,403);
  assert.equal((await call({timestamp:body.timestamp-60000})).status,403);
  assert.equal((await call({nonce:randomBytes(32).toString('base64url')})).status,403);
  host.enabled=false;assert.equal((await call()).status,409);host.enabled=true;
  target.available=false;assert.equal((await call()).status,409);target.available=true;
  await check(await call());
});

test('signed Otter pairing binds a shared, idle child, its active session and the current catalog',async t=>{
  const {call,host,target,catalog,proof,ctx,check}=await pairing(t,'otter');
  for(const extra of [{hostId:undefined},{hostId:' child'},{hostId:'\0'},{nodeId:target.node_id}]) assert.equal((await call(extra)).status,400);
  for(const epoch of [undefined,...invalidEpochs]) assert.equal((await call({computeEpoch:epoch})).status,400);
  assert.equal((await call({computeEpoch:computeEpoch('other')})).status,403);
  assert.equal((await call(proof('child','otter',null))).status,403,'old signature with a new field');
  assert.equal((await call({hostId:'host'})).status,403);
  assert.equal((await call(proof('host','local'))).status,403);
  assert.equal((await call(proof('host'))).status,409);
  assert.equal((await call(proof('unshared'))).status,409);
  assert.equal((await call({},'4:3')).status,403);
  for(const [obj,field,bad,status=409] of [
    [ctx,'workspace','b'.repeat(64),403],[catalog,'bindingVersion',5],[catalog,'enrollmentGeneration',3],
    [catalog,'catalogState','unavailable'],[host,'enabled',false],[host,'online',false],[host,'identityScope','loom_installation'],
    [host,'computeEpoch',undefined],[host,'computeEpoch',computeEpoch('next')],
    [host.apps[0],'connected',false],[host.apps[0],'executionState','running'],[host.apps[0],'appId','other'],
    [host.connections[0],'online',false],[host.connections[0],'state','revoked'],[host.connections[0],'kind','local'],
    [target,'available',false],[target,'catalog_revision',2],[target,'compute_until',Date.now()-1],
  ]) {
    const old=obj[field];obj[field]=bad;assert.equal((await call()).status,status,field);obj[field]=old;
  }
  const results=await Promise.all([call(),call()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  await check(results.find(r=>r.ok));
});

test('only an Otter child may publish a compute grant digest; legacy shared hosts stay unprivileged',async t=>{
  const {catalog,call,enroll,publish}=await pairing(t,'otter');
  const registry=enroll(),{loomId,enrollmentGeneration,hosts:[local,child]}=catalog;
  assert.equal(registry.setAccess(loomId,enrollmentGeneration,true).status,200);
  for(const epoch of invalidEpochs) assert.equal((await publish([local,{...child,computeEpoch:epoch}])).status,400);
  assert.equal((await publish([{...local,apps:child.apps,computeEpoch:child.computeEpoch},child])).status,400);
  for(const patch of [{identityScope:'loom_installation'},{apps:[]},{apps:[{appId:'terminal',displayName:'Terminal'}]},
    {grant_id:'do-not-send'},{grantId:'do-not-send'}]) assert.equal((await publish([local,{...child,...patch}])).status,400);
  assert.equal((await publish(undefined,c=>{c.hosts[1].computeEpoch=computeEpoch('tampered');})).status,403);
  assert.equal((await publish([local,{...child,computeEpoch:undefined}])).status,200);
  const {hosts}=await registry.getResources(loomId).json();
  assert.ok(hosts.every(h=>!Object.hasOwn(h,'computeEpoch')));
  assert.equal((await call()).status,409);
});

test('signed catalog and pairing bind the same grant across withdrawal and re-enablement',async t=>{
  const {call,catalog,proof,check,enroll,publish,target,host}=await pairing(t,'otter');
  const registry=enroll(),{loomId,enrollmentGeneration,hosts}=catalog;
  assert.equal((await call()).status,409);
  assert.equal(registry.setAccess(loomId,enrollmentGeneration,true).status,200);
  assert.equal((await publish()).status,200);
  assert.equal((await registry.getResources(loomId).json()).hosts[1].computeEpoch,host.computeEpoch);
  target.catalog_revision++;
  assert.equal((await publish([hosts[0]])).status,200);
  assert.equal((await call()).status,409);
  host.computeEpoch=computeEpoch('next');target.catalog_revision++;
  assert.equal((await publish()).status,200);
  assert.equal((await call()).status,409,'fresh, unused signature belongs to the withdrawn grant');
  const current=proof();
  await check(await call(current));
  assert.equal((await call(current)).status,409);
  assert.equal(registry.setAccess(loomId,enrollmentGeneration,false).status,200);
  assert.equal((await call(proof())).status,409);
});

test('authorization changed during Hub issuance never promotes an old Otter code',async t=>{
  const {ctx,call,host,db}=await pairing(t,'otter'),fetch=ctx.hub.fetch;
  ctx.hub.fetch=async req=>{
    const response=await fetch(req);
    if(req.method==='POST') host.computeEpoch=computeEpoch('next');
    return response;
  };
  const response=await call();
  assert.equal(response.status,409);assert.doesNotMatch(await response.text(),/orch_loom_/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pairing_codes WHERE code LIKE '%:otter'").get().n,0);
});

test('a Hub receipt without the matching one-time key cannot authorize an Otter credential',async t=>{
  const {call,db}=await pairing(t,'otter');
  db.exec(`CREATE TRIGGER replace_label AFTER INSERT ON pairing_codes BEGIN
    UPDATE pairing_codes SET label='other' WHERE code=NEW.code; END`);
  const r=await call();assert.equal(r.status,503);assert.doesNotMatch(await r.text(),/orch_loom_/);
  assert.equal((await call()).status,409);
});
