import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {normalizeLoomCatalog} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

// Isolate Wrangler's profile before Wrangler is even imported. No user
// credentials, dotenv lookup in a home checkout, metrics or remote preview.
const base=fileURLToPath(new URL('../../target/catalog-smoke/',import.meta.url));
mkdirSync(base,{recursive:true});
const home=mkdtempSync(base+'run-');
for(const k of Object.keys(process.env)) if(/^(CLOUDFLARE_|CF_API_|WRANGLER_)/i.test(k)) delete process.env[k];
for(const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','WRANGLER_HOME','TMP','TEMP','TMPDIR']) process.env[k]=home;
Object.assign(process.env,{CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:home+'/wrangler.log'});
process.chdir(home);
const {localFixture,LocalUser}=await import('./account-fixture.mjs');
const fixture=await localFixture(4898,{catalogReceipts:true});
try {
  const a=new LocalUser(fixture.origin),b=new LocalUser(fixture.origin),machine=new LocalUser(fixture.origin);
  await a.login('A');await b.login('B');
  const check=async(p,status)=>{const r=await p;assert.equal(r.status,status,`${r.url}: ${r.status}`);return r.json();};
  const enroll=(options)=>check(machine.call('/v1/loom/enroll',{method:'POST',body:fixture.enrollment.issue('A',options)}),200);
  const {workspace,loomId}=await enroll(),path=`/v1/looms/${loomId}`;
  const grant=(user,g,method,status)=>check(user.call(`${path}/access/${g}`,{method,body:{}}),status);
  const {sampleHierarchyV3:body,loopbackPublication:wire}=JSON.parse(readFileSync(new URL('./fixtures/loom-naccount-v1.json',import.meta.url))).domainCatalog;
  const cat=normalizeLoomCatalog(loomId,body);
  const sign=(c,g=1)=>fixture.enrollment.publish('A',workspace,loomId,g,c);
  const publishPath=w=>wire.machinePath.replace('{workspace}',w).replace('{loomId}',loomId);
  const send=(v,status,w=workspace)=>check(machine.call(publishPath(w),{method:'PUT',body:v}),status);
  const read=()=>check(a.call(`${path}/resources`),200);
  const {mcp_token}=await check(a.call('/v1/mcp/tokens',{method:'POST',
    body:{label:'catalog-reader',scopes:['nodes_read'],ttl_secs:600}}),201);
  const mcp=async expected=>{
    const methods=[['tools/call',{name:'looms_list',arguments:{}},'content'],
      ['resources/read',{uri:'orch://topology/looms'},'contents']];
    for(const [method,params,field] of methods) {
      const request={method:'POST',headers:{Authorization:`Bearer ${mcp_token}`},body:{jsonrpc:'2.0',id:1,method,params}};
      assert.equal((await machine.call(`/w/${b.account.workspace}/mcp`,request)).status,401);
      const {result}=await check(machine.call(`/w/${workspace}/mcp`,request),200);
      const rows=JSON.parse(result[field][0].text);
      assert.deepEqual(rows.map(r=>r.loomId),[loomId]);
      const [entry]=rows;
      assert.equal(entry.catalogState,expected?'valid':'unavailable',method);
      assert.equal(entry.catalogRevision,expected?.catalogRevision);
      assert.equal(entry.publishedAtMs,expected?.publishedAtMs);
      assert.deepEqual(entry.hosts.map(h=>h.hostId),expected?.hosts.map(h=>h.hostId)??[]);
      assert.equal(entry.canExecute,false);
    }
  };
  const query=(c=cat,w=workspace,g=1)=>fixture.enrollment.receipt('A',w,loomId,g,c);
  const lookup=(v,status,w=workspace)=>check(machine.call(wire.receipt.path.replace('{workspace}',w).replace('{loomId}',loomId),
    {method:wire.receipt.method,body:v}),status);
  const miss={error:'未确认回执。'};
  assert.deepEqual(await lookup(query(),404),miss);
  await send(sign(cat),403);
  await mcp(null);
  await send('x'.repeat(wire.maxEnvelopeBytes+1),413);
  const chunked=await fetch(fixture.origin+publishPath(workspace),{method:'PUT',duplex:'half',
    headers:{'Content-Type':'application/json'},body:new ReadableStream({start(controller){
      controller.enqueue(new Uint8Array(wire.maxEnvelopeBytes));controller.enqueue(new Uint8Array(1));controller.close();
    }}),signal:AbortSignal.timeout(10000)});
  assert.equal(chunked.status,413);await chunked.json();
  await check(a.call(`${path}/access/1`,{method:'PUT',body:{},headers:{Origin:'http://other.invalid'}}),403);
  await grant(b,1,'PUT',404);await grant(a,1,'PUT',200);
  await send({...sign(cat),catalog:{...cat,catalogRevision:2}},403);
  await send(sign(cat),403,b.account.workspace);
  await send(fixture.enrollment.publish('A',b.account.workspace,loomId,1,cat),404,b.account.workspace);
  await send(sign({...cat,hosts:[]}),400);
  await send(sign({...cat,hosts:[...cat.hosts,cat.hosts[1]]}),400);
  await send(sign({...cat,hosts:cat.hosts.map(h=>({...h,address:'private'}))}),400);
  // Simulate loss of the ACK only: the request really commits in workerd.
  const initial=sign(cat);
  const lost=await machine.call(`/w/${workspace}${path}/publish`,{method:'PUT',body:initial});
  await lost.body.cancel();
  const ack={recorded:true,catalogRevision:1};
  assert.deepEqual(await lookup(query(),200),ack); // No write retry to discover the outcome.
  assert.deepEqual(await send(initial,200),ack);
  assert.deepEqual(await lookup(query(),200),ack);
  assert.deepEqual(await lookup(query(cat,b.account.workspace),404,b.account.workspace),miss);
  assert.deepEqual(await lookup(query(),404,b.account.workspace),miss);
  fixture.enrollment.issue('B');
  assert.deepEqual(await lookup(fixture.enrollment.receipt('B',workspace,loomId,1,cat),404),miss);
  assert.deepEqual(await lookup({...query(),signature:initial.signature},404),miss);
  const sameRevision={...cat,hosts:cat.hosts.slice(0,1)};
  assert.deepEqual(await lookup(query(sameRevision),404),miss);
  await send(sign(sameRevision),409);
  const reordered=Object.fromEntries(Object.entries(cat).reverse());
  await send(sign(reordered),409);assert.deepEqual(await lookup(query(reordered),404),miss);
  assert.deepEqual(await lookup(query(sameRevision),404),miss);
  assert.deepEqual(await lookup(query(),200),ack);
  const snapshot=await read();
  await mcp(cat);
  assert.deepEqual(snapshot.hosts,cat.hosts);assert.equal(snapshot.canExecute,false);assert.equal(snapshot.uplinkConnected,false);
  await check(b.call(`${path}/resources`),404);
  const newer={...cat,catalogRevision:2,hosts:cat.hosts.slice(0,1)};
  const race=await Promise.all([newer,{...cat,catalogRevision:2}].map(c=>machine.call(`/w/${workspace}${path}/publish`,{method:'PUT',body:sign(c)})));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await lookup(query(),404),miss); // Only the latest revision is retained.
  assert.equal((await read()).hosts.length,race[0].ok?1:cat.hosts.length);
  await send(initial,409);
  await send(sign({...cat,catalogRevision:3,publishedAtMs:1}),409);
  await send(sign({...newer,catalogRevision:3}),200);
  assert.deepEqual((await read()).hosts,cat.hosts.slice(0,1));
  await grant(a,1,'DELETE',200);await send(sign(newer),403);await grant(a,1,'PUT',409);
  assert.deepEqual(await lookup(query({...newer,catalogRevision:3}),404),miss);
  assert.equal((await read()).catalogState,'unavailable');
  await mcp(null);
  // Expire a *stored* signed snapshot without re-enrolling or clearing any rows.
  const until=Date.now()+6000;
  await enroll({overrides:{verifiedAt:until-wire.maxLifetimeMs}});
  await grant(a,2,'PUT',200);await send(initial,409);await grant(a,1,'DELETE',409);
  await send(sign({...cat,publishedAtMs:until-wire.maxLifetimeMs-1},2),409);
  const live={...cat,publishedAtMs:Date.now()};
  await send(sign(live,2),200);assert.deepEqual(await check(a.call('/v1/nodes'),200),[]);
  await send(sign(cat,2),409);
  await mcp(live);
  assert.deepEqual(await lookup(query(live,workspace,2),200),ack);
  assert.deepEqual(await lookup(query(),404),miss);
  await wait(Math.max(0,until-Date.now()+25));
  assert.equal((await read()).catalogState,'unavailable');
  assert.deepEqual(await lookup(query(live,workspace,2),404),miss);
  await mcp(null);
  await enroll({overrides:{verifiedAt:Date.now()-wire.maxLifetimeMs-1}});
  await grant(a,3,'PUT',409);await send(sign(cat,3),403);
  assert.equal((await read()).catalogAccess.state,'expired');
  assert.deepEqual((await read()).hosts,[]);
  if(process.argv.includes('--real-loom-hierarchy')) {
    const {isolatedLoomHierarchy}=await import('./loom-hierarchy-process.mjs');
    const raw=await isolatedLoomHierarchy();
    const {prepareLocalPublication}=await import('./loom-local-publication.mjs');
    await enroll();
    const scope={origin:fixture.origin,workspace,loomId,bindingVersion:1,enrollmentGeneration:4};
    const signer=fixture.enrollment.installationSigner('A');
    const sample={hierarchy:raw,localHostId:'device-000-local',catalogRevision:1,publishedAtMs:Date.now()};
    await assert.rejects(prepareLocalPublication({...scope,loomId:'loom-'+'0'.repeat(64)},sample,signer),/key mismatch/);
    await assert.rejects(prepareLocalPublication(scope,{...sample,localHostId:'another'},signer),/ambiguous/);
    // No sharing proof exists in schema 3. Even an approved peer is outside this narrow seam.
    const hierarchy={...raw,hosts:[...raw.hosts,{...raw.hosts[0],isLocal:false,hostId:'unshared-peer'}]};
    const pending=await prepareLocalPublication(scope,{...sample,hierarchy},signer);
    const submit=()=>machine.call(pending.path,{method:pending.method,body:pending.body,headers:{'Content-Type':'application/json'}});
    assert.equal((await submit()).status,403);
    await grant(a,4,'PUT',200);
    const projected=normalizeLoomCatalog(loomId,{...raw,publishedAtMs:sample.publishedAtMs});
    assert.ok(projected);assert.equal(Object.hasOwn(projected.hosts[0],'address'),false);
    assert.deepEqual(await check(submit(),200),ack);
    const proof=query(projected,workspace,4);
    assert.equal(pending.submissionDigest,proof.submissionDigest);
    assert.deepEqual(await lookup(proof,200),ack);
    assert.deepEqual((await read()).hosts,projected.hosts);
    await grant(a,4,'DELETE',200);assert.deepEqual(await lookup(query(projected,workspace,4),404),miss);
    console.log('PASS real Loom hierarchy -> synthetic publisher -> local Worker/SQLite readback and withdrawal');
  }
  console.log('PASS local Worker/SQLite: exact receipt recovery, owner isolation, stale generation, withdrawal and live expiry across browser and both MCP readers');
} finally {await fixture.close();}
