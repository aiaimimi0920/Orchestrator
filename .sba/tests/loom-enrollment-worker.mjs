import assert from 'node:assert/strict';

// Runs against the real JS entry, SQLite AccountHub and Rust Worker engine,
// with a deliberately synthetic issuer. This is not real NAccount acceptance.
export async function checkLoomEnrollment({fixture,a,b,anon,ok,post}) {
  const issue=(subject,options)=>fixture.enrollment.issue(subject,options);
  const call=payload=>anon.call('/v1/loom/enroll',post(payload));
  assert.equal((await anon.call('/v1/looms')).status,401);
  assert.deepEqual(await ok(await a.call('/v1/looms')),{looms:[]});
  const ticket=issue('A'), count=fixture.enrollment.stats.tokens;
  assert.equal((await call({...ticket,owner:'B'})).status,400);
  assert.equal((await anon.call('/v1/loom/enroll',{...post(ticket),headers:{'X-Orch-Owner':'verified'}})).status,403);
  assert.equal((await anon.call('/v1/loom/enroll',{...post(ticket),headers:{'X-Orch-Hub-Id':b.account.workspace}})).status,403);
  assert.equal((await call('x'.repeat(4097))).status,413);
  assert.equal(fixture.enrollment.stats.tokens,count);
  const first=await ok(await call(ticket));
  assert.equal(first.workspace,a.account.workspace);assert.equal(first.online,null);assert.equal(first.canExecute,false);
  assert.deepEqual(Object.keys(first).sort(),['canExecute','loomId','online','state','workspace'].sort());
  assert.equal((await call(ticket)).status,409);
  assert.equal((await anon.call('/internal/loom/enroll',post(first))).status,404);
  assert.equal((await a.call('/v1/looms',{headers:{'X-Orch-Session':b.account.guard}})).status,403);
  assert.equal((await anon.call(`/w/${a.account.workspace}/v1/looms`)).status,401);
  assert.deepEqual(await ok(await b.call('/v1/looms')),{looms:[]});
  const own=await ok(await call(issue('B')));
  assert.equal(own.workspace,b.account.workspace);assert.notEqual(own.loomId,first.loomId);
  assert.deepEqual(await ok(await a.call('/v1/nodes')),[]);
  assert.deepEqual(await ok(await b.call('/v1/nodes')),[]);
  const newer=await ok(await call(issue('A')));
  assert.equal(newer.loomId,first.loomId);
  assert.equal((await call(issue('A',{generation:1}))).status,409);
  for(const overrides of [{audience:'https://other.invalid'},{expiresAt:Date.now()-1}]) {
    assert.equal((await call(issue('A',{device:'invalid',overrides}))).status,502);
  }
  const bad=issue('A',{device:'bad-signature'});bad.signature=Buffer.alloc(64).toString('base64');
  assert.equal((await call(bad)).status,403);
  const listed=await ok(await a.call('/v1/looms'));
  assert.equal(listed.looms.length,1);assert.equal(listed.looms[0].enrollmentGeneration,2);
  assert.equal(listed.looms[0].state,'registered');assert.equal(listed.looms[0].online,null);
  assert.equal(listed.looms[0].canExecute,false);
  const catalog=await ok(await a.call(`/v1/looms/${first.loomId}/resources`));
  assert.equal(catalog.protocol,'loom.domain_catalog.v1');
  assert.equal(catalog.loomId,first.loomId);assert.equal(catalog.state,'registered');
  assert.equal(catalog.uplinkConnected,false);assert.equal(catalog.online,null);
  assert.equal(catalog.canExecute,false);assert.equal(catalog.catalogState,'unavailable');
  assert.deepEqual(catalog.hosts,[]);
  assert.equal((await b.call(`/v1/looms/${first.loomId}/resources`)).status,404);
  assert.equal((await a.call(`/v1/looms/${first.loomId}/resources`,{headers:{'X-Orch-Session':b.account.guard}})).status,403);
  assert.equal((await anon.call(`/w/${a.account.workspace}/v1/looms/${first.loomId}/resources`)).status,401);
  const exposed=JSON.stringify([listed,first,catalog]);
  for(const secret of [ticket.ticket,ticket.signature,fixture.enrollment.credentials.NACCOUNT_ORCH_CLIENT_SECRET])
    assert.equal(exposed.includes(secret),false);
  assert.doesNotMatch(exposed,/publicKey|subject|node_token|admin_token/);
}
