import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {digest} from '../../apps/orch-cf-worker/account/identity.mjs';
import {enroll} from '../../apps/orch-cf-worker/account/enrollment.mjs';
import {
  BINDING_SUSPEND_URL,BINDING_TOMBSTONE_URL,ENROLLED_LOOMS_URL,
  createBindingAudit,queryBindingStatus,reconcileWorkspaceBindings,
} from '../../apps/orch-cf-worker/account/binding-audit.mjs';
import {LoomRegistry} from '../../apps/orch-cf-worker/account/loom-registry.mjs';
import {enrollmentFixture} from './loom-enrollment-fixture.mjs';

const issuer='http://127.0.0.1:4891',audience='http://127.0.0.1:4892';
const id='loom-'+'a'.repeat(64);
const owner=await digest(JSON.stringify([issuer,'A']));
const signer=generateKeyPairSync('ed25519');
const key=await crypto.subtle.importKey('raw',signer.publicKey.export({format:'der',type:'spki'}).subarray(-32),'Ed25519',false,['verify']);
function proof(req,overrides={},signingKey=signer.privateKey) {
  const checkedAtMs=Date.now();
  const r={issuer,audience,nonce:req.nonce,subject:'A',loomId:req.loomId,bindingVersion:1,
    enrollmentGeneration:1,status:'active',checkedAtMs,validUntilMs:checkedAtMs+30000,...overrides};
  const message=['orch.synthetic.binding-status.v1',r.issuer,r.audience,r.nonce,r.subject,r.loomId,
    r.bindingVersion,r.enrollmentGeneration,r.status,r.checkedAtMs,r.validUntilMs];
  return {receipt:r,signature:sign(null,Buffer.from(JSON.stringify(message)),signingKey).toString('base64')};
}
function open(file=':memory:') {
  const db=new DatabaseSync(file);
  const storage={sql:{exec:(s,...args)=>{const rows=db.prepare(s).all(...args);return {toArray:()=>rows};}},
    transactionSync:fn=>{db.exec('BEGIN');try {const result=fn();db.exec('COMMIT');return result;}
      catch(e){db.exec('ROLLBACK');throw e;}}};
  const registry=new LoomRegistry(storage);
  const register=(loomId=id,generation=1)=>registry.enroll({loomId,label:'fixture',bindingVersion:1,
    enrollmentGeneration:generation,lastEnrolledAt:Date.now()});
  const audit=(probe,extra)=>createBindingAudit(storage,{issuer,audience,owner,key,probe,...extra});
  return {db,registry,register,audit};
}

test('disabled by default; wrong authority, subject, audience, freshness or nonce never records revocation',async t=>{
  const f=open();t.after(()=>f.db.close());f.register();
  assert.equal((await createBindingAudit(null).check(id)).reason,'disabled');
  assert.throws(()=>f.audit(()=>{}, {issuer:'https://example.invalid'}));
  const changes=[{subject:'B'},{issuer:audience},{audience:issuer},{loomId:'loom-'+'b'.repeat(64)},
    {nonce:'forged'},{checkedAtMs:1,validUntilMs:2},{validUntilMs:Date.now()+60000},
    {bindingVersion:1},{enrollmentGeneration:0}];
  for(const c of changes) assert.equal((await f.audit(req=>proof(req,{status:'revoked',bindingVersion:2,...c})).check(id)).observation,'unconfirmed');
  const badKey=generateKeyPairSync('ed25519').privateKey;
  assert.equal((await f.audit(req=>proof(req,{status:'revoked',bindingVersion:2},badKey)).check(id)).reason,'unverified');
  let saved;
  const a=f.audit(req=>saved??=proof(req));
  assert.equal((await a.check(id)).observation,'active_observed');
  assert.equal((await a.check(id)).reason,'invalid_receipt');
  const requestRevocation=req=>proof(req,{status:'revoked',bindingVersion:2});
  f.db.exec("CREATE TRIGGER no_write AFTER INSERT ON orch_synthetic_revocation_audit BEGIN SELECT RAISE(ABORT,'fixture write failure'); END");
  assert.equal((await f.audit(requestRevocation).check(id)).observation,'unconfirmed');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM orch_synthetic_revocation_audit').get().n,0);
});

test('disconnect, abort deadline and late delivery never create a tombstone or cache a positive decision',async t=>{
  const f=open();t.after(()=>f.db.close());f.register();
  // Keep the real AbortController timer. CPU contention during async signature
  // verification must not also advance the independent receipt-expiry case.
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  let answer=req=>proof(req),deliver,signal;
  const a=f.audit((req,s)=>answer(req,s),{timeoutMs:100});
  assert.equal((await a.check(id)).observation,'active_observed');
  answer=req=>{const late=proof(req,{status:'revoked',bindingVersion:2});now+=100;return late;};
  assert.equal((await a.check(id)).reason,'expired');
  answer=()=>{throw Error('fixture disconnected');};
  assert.equal((await a.check(id)).reason,'unavailable');
  answer=(req,s)=>new Promise(resolve=>{signal=s;deliver=()=>resolve(proof(req,{status:'revoked',bindingVersion:2}));});
  assert.equal((await a.check(id)).reason,'timeout');assert.ok(signal.aborted);
  deliver();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM orch_synthetic_revocation_audit').get().n,0);
  answer=req=>proof(req,{status:'denied'});
  assert.equal((await a.check(id)).observation,'denied_observed');
});

test('out-of-order active cannot undo denial, takeover or verified revocation; local withdrawal is not authority',async t=>{
  const f=open();t.after(()=>f.db.close());f.register();
  let answer,release;
  const a=f.audit(req=>answer(req));
  const delayed=()=>{answer=req=>new Promise(resolve=>{const old=proof(req);release=()=>resolve(old);});return a.check(id);};
  const first=delayed();
  answer=req=>proof(req,{status:'denied'});
  assert.equal((await a.check(id)).observation,'denied_observed');
  release();assert.equal((await first).reason,'stale_binding');
  const second=delayed();f.register(id,2);release();assert.equal((await second).reason,'stale_binding');
  assert.equal(f.registry.setAccess(id,2,false).status,200);
  answer=req=>proof(req,{enrollmentGeneration:2});
  assert.equal((await a.check(id)).observation,'active_observed');
  assert.equal((await f.registry.getResources(id,true).json()).catalogAccess.state,'withdrawn');
  const third=delayed();answer=req=>proof(req,{status:'revoked',bindingVersion:2,enrollmentGeneration:2});
  assert.equal((await a.check(id)).observation,'revoked');release();
  assert.equal((await third).observation,'revoked');
});

test('restart retains tombstone; only fresh installation and independently consumed synthetic enrollment starts clean',async t=>{
  const base=fileURLToPath(new URL('../../target/binding-audit/',import.meta.url));mkdirSync(base,{recursive:true});
  const file=mkdtempSync(base+'run-')+'/fixture.sqlite';
  let f=open(file);t.after(()=>f.db.close());
  const authority=enrollmentFixture(audience);authority.setIssuer(issuer);
  // Use the existing enroll consumer and fixture Ed25519 ticket verifier entirely in process.
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    let status,headers,value;
    const reply={writeHead(n,h){status=n;headers=h;},end(text){value=text;}};
    if(url===issuer+'/oauth2/v1/token')
      authority.token(options.body,{headers:{authorization:options.headers.Authorization}},reply);
    else {
      assert.equal(url,issuer+'/api/loom/v1/enrollment/consume');
      const req=Readable.from([options.body]);req.method='POST';req.headers={authorization:options.headers.Authorization};
      await authority.consume(req,reply,new URL(url));
    }
    return new Response(value,{status,headers});
  });
  const env={...authority.credentials,ACCOUNT_HUB:{idFromName:name=>{assert.equal(name,owner);return name;},
    get:()=>({fetch:async req=>f.registry.enroll(await req.json())})}};
  const consume=async(device)=>{
    const req=new Request(audience+'/v1/loom/enroll',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(authority.issue('A',{device}))});
    const res=await enroll(req,env,{issuer,origin:audience});assert.equal(res.status,200);return (await res.json()).loomId;
  };
  const old=await consume('old-installation');
  let calls=0;
  const a=f.audit(req=>{calls++;return proof(req,{status:'revoked',bindingVersion:2});});
  assert.deepEqual(await a.check(old),{observation:'revoked',bindingVersion:2});
  assert.equal((await a.check(old)).observation,'revoked');assert.equal(calls,1);
  f.db.close();f=open(file);
  const b=f.audit(req=>proof(req));
  assert.equal((await b.check(old)).observation,'revoked');
  assert.equal((await b.check(id)).reason,'not_enrolled');
  const fresh=await consume('replacement-installation');assert.notEqual(fresh,old);
  assert.equal((await b.check(fresh)).observation,'active_observed');
  assert.equal((await f.registry.getResources(fresh,true).json()).catalogAccess.state,'pending');
  assert.equal((await b.check(old)).observation,'revoked');
  const rows=f.db.prepare('SELECT * FROM orch_synthetic_revocation_audit').all();
  assert.equal(rows.length,1);
  assert.deepEqual({...rows[0]},{owner_hash:owner,loom_id:old,binding_version:2,checked_at_ms:rows[0].checked_at_ms});
  assert.ok(rows[0].checked_at_ms>0 && rows[0].checked_at_ms<=Date.now());
});

test('S2S queryBindingStatus suspends denied bindings, purges and tombstones revoked bindings while keeping 4 orch_loom_* tables',async t=>{
  const f=open();t.after(()=>f.db.close());
  const authority=enrollmentFixture(audience);authority.setIssuer(issuer);
  const workspace='c'.repeat(64);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    let status,headers,value;
    const reply={writeHead(n,h){status=n;headers=h;},end(text){value=text;}};
    if(url===issuer+'/oauth2/v1/token') {
      authority.token(options.body,{headers:{authorization:options.headers.Authorization}},reply);
    } else if(url===issuer+'/api/loom/v1/enrollment/consume') {
      const req=Readable.from([options.body]);req.method='POST';req.headers={authorization:options.headers.Authorization};
      await authority.consume(req,reply,new URL(url));
    } else if(url===issuer+'/api/loom/v1/bindings/status') {
      const req=Readable.from([options.body]);req.method='POST';req.headers={authorization:options.headers.Authorization};
      await authority.status(req,reply,new URL(url));
    } else {
      throw Error(`unexpected url ${url}`);
    }
    return new Response(value,{status,headers});
  });
  const stub={fetch:async req=>{
    if(req.url===ENROLLED_LOOMS_URL) return f.registry.enrolledIds();
    if(req.url===BINDING_TOMBSTONE_URL) return f.registry.recordTombstone(await req.json());
    if(req.url===BINDING_SUSPEND_URL) return f.registry.suspendDenied((await req.json()).loomId);
    return f.registry.enroll(await req.json());
  }};
  const env={...authority.credentials,ACCOUNT_HUB:{
    idFromName:name=>name===owner?workspace:'d'.repeat(64),
    idFromString:val=>{assert.equal(val,workspace);return workspace;},
    get:()=>stub,
  }};
  const cfg={issuer,origin:audience};
  const enrollRes=await enroll(new Request(audience+'/v1/loom/enroll',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(authority.issue('A',{device:'s2s'}))}),env,cfg);
  assert.equal(enrollRes.status,200);
  const {loomId}=await enrollRes.json();
  assert.equal(f.registry.setAccess(loomId,1,true).status,200);
  const now=Date.now();
  const cat={protocol:'loom.domain_catalog.v1',loomId,catalogRevision:1,publishedAtMs:now,
    hosts:[{hostId:'device-000-local',identityScope:'loom_installation',name:'Host A',kind:'computer',
      isLocal:true,enabled:true,online:true,lastSeenAt:now,apps:[],connections:[{kind:'local',state:'active',online:true,canExecute:false}],canExecute:false}]};
  assert.equal(f.registry.recordCatalog(loomId,cat,now,{bindingVersion:1,enrollmentGeneration:1,submissionDigest:'x'.repeat(43)}).status,200);

  // Active status succeeds and preserves catalog.
  assert.deepEqual(await queryBindingStatus(env,cfg,workspace,loomId),{observation:'active',bindingVersion:1,enrollmentGeneration:1});
  assert.equal((await f.registry.getResources(loomId,true).json()).catalogState,'valid');

  // Denied status suspends catalog access and clears cached catalog without writing permanent tombstone.
  authority.setBindingState(loomId,'denied');
  assert.deepEqual(await queryBindingStatus(env,cfg,workspace,loomId),{observation:'denied',bindingVersion:1,enrollmentGeneration:1});
  assert.equal((await f.registry.getResources(loomId,true).json()).catalogAccess.state,'withdrawn');
  assert.equal((await f.registry.getResources(loomId,true).json()).catalogState,'unavailable');
  assert.equal(f.registry.hasTombstone(loomId),null);

  // Revoked status via reconcileWorkspaceBindings purges registry/catalog and writes orch_binding_tombstone.
  authority.setBindingState(loomId,'revoked');
  assert.deepEqual(await reconcileWorkspaceBindings(env,cfg,workspace),{ok:true,checked:1});
  assert.equal(f.registry.getResources(loomId,true).status,404);
  assert.deepEqual((await f.registry.list().json()).looms,[]);
  assert.equal(f.registry.setAccess(loomId,1,true).status,403);
  assert.equal(f.registry.recordCatalog(loomId,cat,Date.now(),{bindingVersion:2,enrollmentGeneration:1,submissionDigest:'x'.repeat(43)}).status,403);
  assert.equal(f.registry.enroll({loomId,label:'resurrect',bindingVersion:2,enrollmentGeneration:2,lastEnrolledAt:Date.now()}).status,409);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name LIKE 'orch_loom_%'").get().n,4);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM orch_binding_tombstone WHERE loom_id=?').get(loomId).n,1);
});
