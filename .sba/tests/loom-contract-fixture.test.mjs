import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import {fileURLToPath} from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { enroll, ENROLLMENT_URL, validEnrollmentInput, verifiedEnrollment } from '../../apps/orch-cf-worker/account/enrollment.mjs';
import { LoomRegistry, normalizeLoomCatalog } from '../../apps/orch-cf-worker/account/loom-registry.mjs';
import {catalogPreview,configuration,receiptEnabled,receiptPreview} from '../../apps/orch-cf-worker/account/identity.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/loom-naccount-v1.json', import.meta.url), 'utf8'));

test('catalog writes require both a loopback audience and loopback issuer',()=>{
  const env={ORCH_APP_ORIGIN:'http://127.0.0.1:9999',NACCOUNT_CLIENT_ID:'fixture',ORCH_MASTER_SECRET:'only-for-tests'};
  assert.equal(catalogPreview(configuration(env)),false);
  env.NACCOUNT_TEST_ISSUER='http://127.0.0.1:3456';
  assert.equal(catalogPreview(configuration(env)),true);
  assert.equal(receiptPreview(configuration(env),env),false);
  env.ORCH_TEST_CATALOG_RECEIPTS='1';
  assert.equal(receiptPreview(configuration(env),env),true);
  env.ORCH_APP_ORIGIN='https://orch.example.test';
  assert.equal(catalogPreview(configuration(env)),false);
  delete env.NACCOUNT_TEST_ISSUER;
  assert.equal(catalogPreview(configuration(env)),false);
  assert.equal(receiptPreview(configuration(env),env),false);
  assert.equal(receiptEnabled(configuration(env),env),false);
  delete env.ORCH_TEST_CATALOG_RECEIPTS;
  env.NACCOUNT_ORCH_BINDING_STATUS='1';
  assert.equal(receiptEnabled(configuration(env),env),true);
  assert.equal(catalogPreview(configuration(env)),false);
  env.ORCH_APP_ORIGIN='http://127.0.0.1:9999';
  assert.equal(receiptEnabled(configuration(env),env),false);
});

function ed25519SpkiFromRaw(raw) {
  // ASN.1 SubjectPublicKeyInfo prefix for Ed25519 (OID 1.3.101.112)
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki' });
}

function sqliteStorage(file=':memory:') {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS nodes (node_id TEXT PRIMARY KEY)');
  const storage = {
    sql: {
      exec: (sql, ...args) => {
        const rows = db.prepare(sql).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync: fn => {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return { db, storage };
}

test('exact receipt survives reopen, failed replacement rolls back, unknown lookup is read-only',async t=>{
  const base=fileURLToPath(new URL('../../target/catalog-receipt/',import.meta.url));mkdirSync(base,{recursive:true});
  const file=mkdtempSync(base+'run-')+'/local.sqlite';
  let f=sqliteStorage(file),r=new LoomRegistry(f.storage);t.after(()=>f.db.close());
  const loomId=fixture.enrollment.goldenVector.loomId,now=Date.now();
  const proof={bindingVersion:1,enrollmentGeneration:1};
  const claims=n=>({...proof,catalogRevision:n,submissionDigest:createHash('sha256').update(`fixture-${n}`).digest('base64url')});
  const write=n=>r.recordCatalog(loomId,{...fixture.domainCatalog.sampleHierarchyV3,publishedAtMs:now,catalogRevision:n},now,claims(n));
  const query=n=>r.lookupReceipt(loomId,claims(n));
  assert.equal(query(1).status,404);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'orch_loom_%'").get().n,0);
  assert.equal(r.enroll({loomId,label:'fixture',...proof,lastEnrolledAt:now}).status,200);
  assert.equal(r.setAccess(loomId,1,true).status,200);assert.equal(write(1).status,200);
  f.db.exec("CREATE TRIGGER receipt_fault BEFORE INSERT ON orch_loom_receipt BEGIN SELECT RAISE(ABORT,'receipt fault'); END");
  assert.throws(()=>write(2),/receipt fault/);
  f.db.close();f=sqliteStorage(file);r=new LoomRegistry(f.storage);
  f.db.exec('PRAGMA query_only=ON');
  assert.deepEqual(await query(1).json(),{recorded:true,catalogRevision:1});assert.equal(query(2).status,404);
  assert.equal(f.db.prepare('SELECT catalog_revision FROM orch_loom_catalog').get().catalog_revision,1);
  f.db.exec('PRAGMA query_only=OFF; DROP TRIGGER receipt_fault');
  assert.equal(write(2).status,200);assert.equal(query(1).status,404);assert.equal(query(2).status,200);
  let clock=now-1;
  t.mock.method(Date,'now',()=>clock);
  assert.equal(query(2).status,404);
  assert.equal(r.setAccess(loomId,1,true).status,409);
  assert.equal(r.recordCatalog(loomId,fixture.domainCatalog.sampleHierarchyV3,clock,claims(3)).status,403);
  assert.deepEqual((await r.getResources(loomId,true).json()).hosts,[]);
  clock=now;
  for(const at of [now-1,now+1]) {
    f.db.prepare('UPDATE orch_loom_catalog SET published_at_ms=?').run(at);
    assert.equal(query(2).status,404);
    assert.equal((await r.getResources(loomId,true).json()).catalogRevision,null);
  }
  f.db.prepare('UPDATE orch_loom_catalog SET published_at_ms=?').run(now);
  f.db.exec('UPDATE orch_loom_catalog_access SET enabled=2');
  assert.equal(query(2).status,404);
  assert.equal(r.getResources(loomId,true).status,500);
  assert.equal(r.setAccess(loomId,1,true).status,409);
  f.db.exec('UPDATE orch_loom_catalog_access SET enabled=1');
  clock=now+299999;
  assert.equal(query(2).status,200);
  clock++;
  assert.equal(query(2).status,404);
});

test('versioned fixture golden Ed25519 vectors match NAccount bind, grant, and consume wire schemas', async () => {
  assert.equal(fixture.fixtureVersion, '1.0.0');
  const { enrollment } = fixture;
  const g = enrollment.goldenVector;
  const rawPub = Buffer.from(g.publicKey, 'base64');
  assert.equal(rawPub.length, 32);
  assert.equal(g.loomId, 'loom-' + createHash('sha256').update(rawPub).digest('hex'));

  const keyObj = ed25519SpkiFromRaw(rawPub);
  for (const op of ['bind','grant','consume']) {
    const values={issuer:enrollment.issuer,clientId:enrollment.loomClientId,audience:enrollment.audience,...g};
    assert.deepEqual(JSON.parse(g[`${op}Payload`]), enrollment.proofSigningSchemas[op].map(field=>values[field] ?? field));
  }
  for (const [payload, signature] of [
    [g.bindPayload, g.bindSignature],
    [g.grantPayload, g.grantSignature],
    [g.consumePayload, g.consumeSignature],
  ]) {
    assert.equal(verify(null, Buffer.from(payload, 'utf8'), keyObj, Buffer.from(signature, 'base64')), true);
  }
  assert.deepEqual(JSON.parse(g.consumePayload), [
    enrollment.protocol,
    'consume',
    enrollment.issuer,
    enrollment.audience,
    g.ticket,
  ]);
  assert.equal(validEnrollmentInput({ ticket: g.ticket, signature: g.consumeSignature }), true);

  const cfg = { issuer: enrollment.issuer, origin: enrollment.audience };
  const verifiedAt = Date.now() - 1000;
  const consumeRecord = {
    protocol: enrollment.protocol,
    issuer: enrollment.issuer,
    subject: g.subject,
    audience: enrollment.audience,
    loomId: g.loomId,
    publicKey: g.publicKey,
    label: g.label,
    bindingVersion: g.bindingVersion,
    enrollmentGeneration: g.enrollmentGeneration,
    verifiedAt,
    expiresAt: verifiedAt + 120000,
  };
  assert.deepEqual(Object.keys(consumeRecord).sort(), [...enrollment.consumeResponseExactKeys].sort());
  assert.equal(await verifiedEnrollment(consumeRecord, cfg, verifiedAt + 100), true);
});

test('enrollment consumer enforces NAccount key, label, and S2S token scope constraints', async t => {
  const { enrollment } = fixture;
  const g = enrollment.goldenVector;
  const cfg = { issuer: enrollment.issuer, origin: enrollment.audience };
  const now = Date.now();
  const baseRecord = {
    protocol: enrollment.protocol,
    issuer: enrollment.issuer,
    subject: g.subject,
    audience: enrollment.audience,
    loomId: g.loomId,
    publicKey: g.publicKey,
    label: g.label,
    bindingVersion: 1,
    enrollmentGeneration: 1,
    verifiedAt: now - 1000,
    expiresAt: now + 120000,
  };

  // Zero/identity Ed25519 key must be rejected even if loomId matches SHA-256(key).
  const zeroKey = Buffer.alloc(32, 0);
  const zeroLoomId = 'loom-' + createHash('sha256').update(zeroKey).digest('hex');
  assert.equal(await verifiedEnrollment({ ...baseRecord, publicKey: zeroKey.toString('base64'), loomId: zeroLoomId }, cfg, now), false);
  for (const badLabel of ['', '   ', 'bad\nlabel', 'bad\x00label']) {
    assert.equal(await verifiedEnrollment({ ...baseRecord, label: badLabel }, cfg, now), false);
  }

  // Token response with wrong scope fails closed with 502 without calling consume.
  const calls = [];
  let scope;
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.json({ access_token: 'short-token', token_type: 'Bearer', expires_in: 60, scope });
  });
  const req = new Request(cfg.origin + '/v1/loom/enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: g.ticket, signature: g.consumeSignature }),
  });
  const env = {
    NACCOUNT_ORCH_CLIENT_ID: enrollment.orchClientId,
    NACCOUNT_ORCH_CLIENT_SECRET: 'fixture-secret',
    ACCOUNT_HUB: {
      idFromName: name => ({ toString: () => createHash('sha256').update(name).digest('hex') }),
      get: () => ({ fetch: async () => Response.json({ registered: true }) }),
    },
  };
  for (scope of [undefined,'openid profile','loom.enroll.consume extra']) {
    const before=calls.length;
    assert.equal((await enroll(req.clone(), env, cfg)).status, 502);
    assert.equal(calls.length, before+1);
  }

  // Valid S2S token scope + exact NAccount consume response succeeds and matches response keys.
  const stored = [];
  env.ACCOUNT_HUB = {
    idFromName: name => ({ toString: () => createHash('sha256').update(name).digest('hex') }),
    get: id => ({
      fetch: async internalReq => {
        assert.equal(internalReq.url, ENROLLMENT_URL);
        stored.push({ workspace: id.toString(), body: await internalReq.json() });
        return Response.json({ registered: true });
      },
    }),
  };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.endsWith('/oauth2/v1/token')) {
      assert.equal(opts.body.get('grant_type'), enrollment.tokenRequest.grant_type);
      assert.equal(opts.body.get('scope'), enrollment.tokenRequest.scope);
      return Response.json({ access_token: 'valid-s2s-token', ...enrollment.tokenResponse });
    }
    const consumeBody = JSON.parse(opts.body);
    assert.deepEqual(Object.keys(consumeBody).sort(), [...enrollment.consumeRequestExactKeys].sort());
    assert.equal(consumeBody.audience, cfg.origin);
    return Response.json(baseRecord);
  });
  const okRes = await enroll(new Request(cfg.origin + '/v1/loom/enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: g.ticket, signature: g.consumeSignature }),
  }), env, cfg);
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.deepEqual(Object.keys(okBody).sort(), [...enrollment.enrollResponseExactKeys].sort());
  assert.deepEqual(
    { state: okBody.state, online: okBody.online, canExecute: okBody.canExecute },
    enrollment.expectedEnrollResult,
  );
  assert.equal(stored.length, 1);
});

test('read-only Loom domain catalog normalizes Loom schema v3 hierarchy without granting execution or leaking secrets', async () => {
  const { enrollment, domainCatalog } = fixture;
  const { loomId, label } = enrollment.goldenVector;
  const { db, storage } = sqliteStorage();
  try {
    const registry = new LoomRegistry(storage);
    assert.equal(registry.getResources(loomId).status, 404);
    assert.equal(registry.recordCatalog(loomId, domainCatalog.sampleHierarchyV3).status, 404);

    const enrolledAt = Date.now() - 500;
    assert.equal(registry.enroll({
      loomId,
      label,
      bindingVersion: 1,
      enrollmentGeneration: 1,
      lastEnrolledAt: enrolledAt,
    }).status, 200);

    const beforeCatalog = await registry.getResources(loomId).json();
    assert.equal(beforeCatalog.protocol, domainCatalog.protocol);
    assert.equal(beforeCatalog.state, 'registered');
    assert.equal(beforeCatalog.uplinkConnected, false);
    assert.equal(beforeCatalog.online, null);
    assert.equal(beforeCatalog.canExecute, false);
    assert.equal(beforeCatalog.catalogState, 'unavailable');
    assert.deepEqual(beforeCatalog.hosts, []);

    // Forbidden secret keys anywhere in hierarchy must be rejected.
    const leaked = structuredClone(domainCatalog.sampleHierarchyV3);
    leaked.hosts[0].node_token = 'must-reject';
    assert.equal(normalizeLoomCatalog(loomId, leaked), null);
    assert.equal(registry.recordCatalog(loomId, leaked).status, 400);

    const proof={bindingVersion:1,enrollmentGeneration:1};
    assert.equal(registry.setAccess(loomId,1,true).status,200);
    const recorded = registry.recordCatalog(loomId, {
      ...domainCatalog.sampleHierarchyV3,
      catalogRevision: 2,
      publishedAtMs: enrolledAt + 100,
    }, enrolledAt + 200,proof);
    assert.equal(recorded.status, 200);
    assert.equal(registry.recordCatalog(loomId, { ...domainCatalog.sampleHierarchyV3, catalogRevision: 1 },Date.now(),proof).status, 409);

    const afterCatalog = await registry.getResources(loomId).json();
    const realNow=Date.now;
    try {
      Date.now=()=>enrolledAt+300000;
      const expired=await registry.getResources(loomId,true).json();
      assert.equal(expired.catalogAccess.state,'expired');
      assert.equal(expired.catalogState,'unavailable');
      assert.deepEqual(expired.hosts,[]);
      assert.equal(registry.setAccess(loomId,1,true).status,409);
      assert.equal(registry.recordCatalog(loomId,domainCatalog.sampleHierarchyV3,Date.now(),proof).status,403);
    } finally {Date.now=realNow;}
    assert.equal(afterCatalog.catalogState, 'valid');
    assert.equal(afterCatalog.catalogRevision, 2);
    assert.equal(afterCatalog.uplinkConnected, false);
    assert.equal(afterCatalog.online, null);
    assert.equal(afterCatalog.canExecute, false);
    assert.equal(afterCatalog.hosts.length, 3);
    assert.equal(afterCatalog.hosts[0].identityScope, 'loom_installation');
    assert.equal(afterCatalog.hosts[1].apps[0].appId, 'otter');
    assert.equal(afterCatalog.hosts[2].apps[0].appId, 'otter');
    assert.equal(afterCatalog.hosts[2].apps[0].connected, false);
    assert.equal(afterCatalog.hosts[2].connections[0].kind, 'device_session');
    assert.equal(afterCatalog.hosts[2].connections[0].online, false);
    assert.equal(Object.hasOwn(afterCatalog.hosts[2].connections[0], 'serverId'), false);
    assert.equal(Object.hasOwn(afterCatalog.hosts[2].connections[0], 'capabilitiesVerified'), false);
    assert.ok(afterCatalog.hosts.every(h => h.canExecute === false));

    const serialized = JSON.stringify(afterCatalog);
    for (const secretKey of domainCatalog.forbiddenPublicKeys) {
      assert.equal(serialized.includes(`"${secretKey}"`), false, `forbidden key ${secretKey} leaked`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n, 0);
    const raw=structuredClone(domainCatalog.sampleHierarchyV3);
    raw.hosts[0].enabled='false';
    assert.equal(registry.recordCatalog(loomId,raw).status,400);
    assert.equal(registry.recordCatalog(loomId,{...domainCatalog.sampleHierarchyV3,loomId:'different'}).status,400);
    const other=sqliteStorage();
    try {assert.equal(new LoomRegistry(other.storage).getResources(loomId).status,404);}
    finally {other.db.close();}
    db.prepare('UPDATE orch_loom_catalog SET catalog_json=?').run('null');
    assert.equal(registry.getResources(loomId).status,500);
  } finally {
    db.close();
  }
});
