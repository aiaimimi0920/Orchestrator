import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProductionOps, executeSbaRequest } from '../deployer.mjs';
import { stagingPlan } from '../staging-lifecycle.mjs';
import { releaseIdFor, toolEnvironment, trustedSource, workerConfig } from '../worker-package.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));
const sbaDir = resolve(testsDir, '..');
const repoRoot = resolve(sbaDir, '..');
const springbokRoot = resolve(repoRoot, '..', 'SpringBok');

const { validateManifest, validateRequest, validateResult } = await import(
  pathToFileURL(join(springbokRoot, 'src', 'sba', 'contract.mjs')).href
);
const { deploymentDeclaration, deploymentSecrets, automaticConfiguration, deploymentTargets } =
  await import(pathToFileURL(join(springbokRoot, 'cloud', 'deployment-contract.mjs')).href);

const manifestRaw = JSON.parse(readFileSync(join(sbaDir, 'manifest.json'), 'utf8'));
const deploymentRaw = JSON.parse(readFileSync(join(sbaDir, 'deployment.json'), 'utf8'));

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const SHA_V1 = '1111111111111111111111111111111111111111';
const SHA_V2 = '2222222222222222222222222222222222222222';
const DIGEST_64 = 'a'.repeat(64);

const WRITE_ENV = {
  ORCH_CLOUDFLARE_API_TOKEN: 'cf_secret_token_do_not_expose_123456',
  ORCH_ADMIN_TOKEN: 'admin_secret_token_do_not_expose_123456',
  ORCH_MASTER_SECRET: 'master_kek_secret_do_not_expose_123456',
};

function createMockOps() {
  const state = {
    publishedWorkers: [],
    deletedResources: [],
    checkedReleases: [],
  };
  return {
    state,
    ops: {
      async initialWorkerExists({ workerName }) { return state.publishedWorkers.includes(workerName); },
      async verifyAccountSubdomain() {},
      async ensureStagingLifecycle() {},
      async snapshotUpdateState({ workerName, snapshotsBucket }) {
        return { witness: { workerName, snapshotsBucket, bucketCreatedAt: '2026-12-01T00:00:00Z', objects: [] }, backupDir: null };
      },
      async verifyUpdatePreservation({ witness }) {
        assert.ok(witness);
      },
      async buildAndPublishWorker({ configuration, secretsMap, beforePublish, releaseId }) {
        await beforePublish();
        state.releaseId = releaseId;
        assert.equal(Object.hasOwn(secretsMap,'ORCH_ADMIN_TOKEN'),false);
        assert.equal(secretsMap.ORCH_MASTER_SECRET, WRITE_ENV.ORCH_MASTER_SECRET);
        state.publishedWorkers.push(configuration.workerName);
      },
      async verifyPublicAndMcpGate({ originUrl, browserOrigin, releaseId }) {
        state.checkedReleases.push(releaseId);
        assert.match(originUrl, /\.workers\.dev$/);
        assert.equal(browserOrigin, 'https://orch.yamiyu.com');
        return { status: 'ok', mcp_endpoint: '/mcp' };
      },
      async deletePreviewResource({ row }) {
        state.deletedResources.push(row.key);
        return 'removed';
      },
    },
  };
}

function buildGeneratedConfig(envName = 'prod') {
  return automaticConfiguration(
    deploymentRaw,
    {},
    {
      snapshots: {
        kind: 'r2',
        accountId: ACCOUNT_ID,
        remoteId: `orch-${envName}-snapshots`,
        name: `orch-${envName}-snapshots`,
      },
    },
    { runtime: { accountId: ACCOUNT_ID } },
    envName,
    { runtime: { subdomain: 'mimi-edge' } }
  );
}

test('manifest v3 and deployment v2 satisfy SpringBok canonical contract & secret parity', () => {
  const manifest = validateManifest(manifestRaw);
  const declaration = deploymentDeclaration(deploymentRaw);
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(declaration.schemaVersion, 2);

  const expectedSecrets = deploymentSecrets(declaration).sort();
  const actualSecrets = [...manifest.secrets].sort();
  assert.deepEqual(expectedSecrets, actualSecrets);
  assert.deepEqual(manifest.repairs.map(r=>r.id),['complete-unpublished-hub']);

  const cfg = buildGeneratedConfig('prod');
  const targets = deploymentTargets(declaration, cfg);
  assert.equal(targets.length, 2);
  assert.equal(cfg.workerName, 'orch-prod-hub');
  assert.equal(cfg.workerOrigin, 'https://orch-prod-hub.mimi-edge.workers.dev');
  assert.equal(cfg.snapshotsBucket, 'orch-prod-snapshots');
});

test('supported actions succeed; actions without recovery evidence stop before any provider call', async () => {
  const { state, ops } = createMockOps();
  const cfgProd = buildGeneratedConfig('prod');

  // 1. deploy (current application version)
  const deployReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'1'.repeat(32)}`,
      action: 'deploy',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V1,
      applicationId: manifestRaw.id,
      applicationVersion: manifestRaw.version,
      environment: 'prod',
      configuration: cfgProd,
      previous: null,
    },
    manifestRaw
  );
  const deployRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestRaw,
    request: deployReq,
    env: WRITE_ENV,
    ops,
  });
  validateResult(deployRes, deployReq);
  assert.equal(deployRes.status, 'succeeded');
  const repeated = await executeSbaRequest({repoRoot, manifest: manifestRaw, request: deployReq, env: WRITE_ENV, ops});
  validateResult(repeated, deployReq);
  assert.equal(repeated.errorCode, 'ORCH_DEPLOY_TARGET_EXISTS');
  assert.deepEqual(state.publishedWorkers, [cfgProd.workerName]);

  // 2. verify (must succeed with placeholder `verification-not-applicable` secrets!)
  const verifyReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'2'.repeat(32)}`,
      action: 'verify',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V1,
      applicationId: manifestRaw.id,
      applicationVersion: manifestRaw.version,
      environment: 'prod',
      configuration: cfgProd,
      previous: { sourceSha: SHA_V1, applicationVersion: manifestRaw.version },
    },
    manifestRaw
  );
  const verifyRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestRaw,
    request: verifyReq,
    env: {
      ORCH_CLOUDFLARE_API_TOKEN: 'verification-not-applicable',
      ORCH_ADMIN_TOKEN: 'verification-not-applicable',
      ORCH_MASTER_SECRET: 'verification-not-applicable',
    },
    ops,
  });
  validateResult(verifyRes, verifyReq);
  assert.equal(verifyRes.status, 'succeeded');
  assert.match(state.releaseId,/^[a-f0-9]{64}$/);
  assert.deepEqual(state.checkedReleases,[state.releaseId,state.releaseId]);

  // Bump manifest in-memory to 0.2.0 for update / preview / repair contract verification
  const manifestV2 = { ...manifestRaw, version: '0.2.0' };
  const noProviderAccess = new Proxy({}, { get(_target, name) {
    throw new Error(`unexpected provider access: ${String(name)}`);
  } });
  function assertRefused(result, request, code) {
    validateResult(result, request);
    assert.equal(result.status, 'failed');
    assert.equal(result.errorCode, code);
    assert.deepEqual(result.checks.map(c => c.id), ['request-validated']);
    assert.equal(result.lifecycle, undefined);
  }

  // 3. update (0.1.0 -> 0.2.0): backs up R2 & Worker bindings, publishes additive DO migration, and verifies preservation
  const updateReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'3'.repeat(32)}`,
      action: 'update',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V2,
      applicationId: manifestV2.id,
      applicationVersion: '0.2.0',
      environment: 'prod',
      configuration: cfgProd,
      previous: { sourceSha: SHA_V1, applicationVersion: '0.1.0' },
    },
    manifestV2
  );
  const updateRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestV2,
    request: updateReq,
    env: WRITE_ENV,
    ops,
  });
  validateResult(updateRes, updateReq);
  assert.equal(updateRes.status, 'succeeded');
  assert.ok(updateRes.checks.some(c => c.id === 'backup-created' && c.passed));
  assert.ok(updateRes.checks.some(c => c.id === 'data-preserved' && c.passed));

  // 4. Use the environment and inventory keys generated by service-preview.mjs.
  const previewEnvironment='test-abcd12345678';
  const cfgPreview = buildGeneratedConfig(previewEnvironment);
  const previewResources = [
    {
      key: 'target-0',
      kind: 'worker',
      accountId: ACCOUNT_ID,
      remoteId: cfgPreview.workerName,
      name: cfgPreview.workerName,
    },
    {
      key: 'resource-snapshots',
      kind: 'r2',
      accountId: ACCOUNT_ID,
      remoteId: cfgPreview.snapshotsBucket,
      name: cfgPreview.snapshotsBucket,
    },
    {
      key: 'target-1',
      kind: 'domain',
      accountId: ACCOUNT_ID,
      remoteId: cfgPreview.workerOrigin,
      name: cfgPreview.workerOrigin,
    },
  ];
  const previewReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'4'.repeat(32)}`,
      action: 'preview',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V2,
      applicationId: manifestV2.id,
      applicationVersion: '0.2.0',
      environment: previewEnvironment,
      configuration: cfgPreview,
      previous: { sourceSha: SHA_V1, applicationVersion: '0.1.0' },
      context: {
        source: {
          instanceId: `dc-${'1'.repeat(32)}`,
          taskId: `dc-${'1'.repeat(32)}`,
          sourceSha: SHA_V1,
          applicationVersion: '0.1.0',
          environment: 'prod',
          configuration: cfgProd,
          resources: [
            {
              key: 'worker',
              kind: 'worker',
              accountId: ACCOUNT_ID,
              remoteId: cfgProd.workerName,
              name: cfgProd.workerName,
            },
            {
              key: 'snapshots',
              kind: 'r2',
              accountId: ACCOUNT_ID,
              remoteId: cfgProd.snapshotsBucket,
              name: cfgProd.snapshotsBucket,
            },
          ],
          resultDigest: DIGEST_64,
        },
        resources: previewResources,
        urls: [cfgPreview.workerOrigin],
      },
    },
    manifestV2
  );
  const previewRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestV2,
    request: previewReq,
    env: WRITE_ENV,
    ops: noProviderAccess,
  });
  assertRefused(previewRes, previewReq, 'ORCH_PREVIEW_MIGRATION_UNSUPPORTED');

  // 5. destroy-preview
  const destroyReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'5'.repeat(32)}`,
      action: 'destroy-preview',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V2,
      applicationId: manifestV2.id,
      applicationVersion: '0.2.0',
      environment: previewEnvironment,
      configuration: cfgPreview,
      previous: { sourceSha: SHA_V2, applicationVersion: '0.2.0' },
      context: {
        instanceId: `dc-${'4'.repeat(32)}`,
        previewTaskId: `dc-${'4'.repeat(32)}`,
        resultDigest: DIGEST_64,
        resources: previewResources,
      },
    },
    manifestV2
  );
  const destroyRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestV2,
    request: destroyReq,
    env: WRITE_ENV,
    ops,
  });
  validateResult(destroyRes, destroyReq);
  assert.equal(destroyRes.status, 'succeeded');
  assert.deepEqual(state.deletedResources, ['target-0', 'resource-snapshots']);
  for(const change of [{environment:'prod'}, {configuration:cfgProd},
      {context:{...destroyReq.context,resources:previewResources.slice(1)}},
      ...[{accountId:'f'.repeat(32)},{remoteId:cfgProd.workerName},{key:'unexpected'}].map(row=>
        ({context:{...destroyReq.context,resources:[{...previewResources[0],...row},...previewResources.slice(1)]}}))]) {
    const altered={...destroyReq,...change};
    const result=await executeSbaRequest({repoRoot,manifest:manifestV2,request:altered,env:WRITE_ENV,ops:noProviderAccess});
    assertRefused(result,altered,'ORCH_DESTROY_CONTEXT_INVALID');
  }
  const attempted=[];
  const lost=await executeSbaRequest({repoRoot,manifest:manifestV2,request:destroyReq,env:WRITE_ENV,
    ops:{async deletePreviewResource({row}) {attempted.push(row.kind);throw Error('ambiguous');}}});
  validateResult(lost,destroyReq);
  assert.equal(lost.status,'unknown');
  assert.deepEqual(attempted,['worker']);
  assert.ok(lost.lifecycle.resources.every(row=>row.status==='unknown'));

  // 6. repair
  const repairReq = validateRequest(
    {
      schemaVersion: 3,
      taskId: `dc-${'6'.repeat(32)}`,
      action: 'repair',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V2,
      applicationId: manifestV2.id,
      applicationVersion: '0.2.0',
      environment: 'prod',
      configuration: cfgProd,
      previous: { sourceSha: SHA_V1, applicationVersion: '0.1.0' },
      context: {
        repairId: 'complete-unpublished-hub',
        parentTaskId: `dc-${'3'.repeat(32)}`,
        parentRunId: 987654,
        requestDigest: DIGEST_64,
        resultDigest: DIGEST_64,
        errorCode: 'ORCH_R2_LIFECYCLE_UNVERIFIED',
      },
    },
    manifestV2
  );
  const repairRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestV2,
    request: repairReq,
    env: WRITE_ENV,
    ops: noProviderAccess,
  });
  assertRefused(repairRes, repairReq, 'ORCH_REPAIR_BASELINE_UNAVAILABLE');
  assert.throws(()=>validateRequest({...repairReq,context:{...repairReq.context,
    repairId:'reconcile-secret-or-postcheck',errorCode:'ORCH_POSTCHECK_FAILED'}},manifestV2),/SBA_REPAIR_INVALID/);
});

test('springbok.mjs CLI writes atomic ResultPath and never leaks secrets on preflight failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-sba-cli-'));
  try {
    const reqFile = join(dir, 'request.json');
    const resFile = join(dir, 'result.json');
    const badReq = {
      schemaVersion: 3,
      taskId: `dc-${'9'.repeat(32)}`,
      action: 'deploy',
      repository: 'aiaimimi0920/Orchestrator',
      sourceSha: SHA_V1,
      applicationId: manifestRaw.id,
      applicationVersion: manifestRaw.version,
      environment: 'prod',
      configuration: buildGeneratedConfig('prod'),
      previous: null,
    };
    writeFileSync(reqFile, JSON.stringify(badReq), 'utf8');

    const proc = spawnSync(
      process.execPath,
      [join(sbaDir, 'springbok.mjs'), '-RequestPath', reqFile, '-ResultPath', resFile],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          ORCH_CLOUDFLARE_API_TOKEN: '',
          ORCH_ADMIN_TOKEN: 'short',
          ORCH_MASTER_SECRET: 'SUPER_SENSITIVE_MASTER_SECRET_VALUE',
        },
        encoding: 'utf8',
      }
    );
    assert.equal(proc.status, 1);
    const rawOut = readFileSync(resFile, 'utf8');
    assert.ok(!rawOut.includes('SUPER_SENSITIVE_MASTER_SECRET_VALUE'));
    assert.ok(!proc.stdout.includes('SUPER_SENSITIVE_MASTER_SECRET_VALUE'));
    assert.ok(!proc.stderr.includes('SUPER_SENSITIVE_MASTER_SECRET_VALUE'));

    const parsed = JSON.parse(rawOut);
    validateResult(parsed, validateRequest(badReq, manifestRaw));
    assert.equal(parsed.status, 'failed');
    assert.equal(parsed.errorCode, 'ORCH_SECRETS_MISSING_OR_WEAK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only initialize staging expiry in a new dedicated bucket; do not rewrite custom rules', () => {
  const abort = { id: 'abort', enabled: true, conditions: { prefix: '' },
    abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } } };
  const [preserved, expiry] = stagingPlan([abort]);
  assert.deepEqual(preserved, abort);
  assert.equal(expiry.conditions.prefix, 'orch-staging/');
  assert.deepEqual(expiry.deleteObjectsTransition.condition, { type: 'Age', maxAge: 86400 });
  assert.equal(stagingPlan([abort, expiry]), 'ready');
  for (const p of ['', 'snapshots/', 'snapshots/proj/', 'orch-', 'orch-staging/sub/']) {
    assert.equal(stagingPlan([expiry, { ...expiry, id: 'other', conditions: { prefix: p } }]), 'conflict');
  }
  assert.equal(stagingPlan(null), 'conflict');
  assert.equal(stagingPlan([{ ...expiry, enabled: false }]), 'conflict');
  const other = { ...expiry, id: 'unrelated', conditions: { prefix: 'other/' } };
  assert.equal(stagingPlan([other]), 'conflict');
  assert.equal(stagingPlan([expiry, other]), 'ready'); // no write
});

test('Loom service is mandatory on the canonical deployment and not passed to build tools or other instances', async () => {
  const {ops}=createMockOps();
  let sent;
  ops.buildAndPublishWorker=async ({secretsMap})=>{sent=secretsMap;};
  const request={schemaVersion:3,taskId:`dc-${'a'.repeat(32)}`,action:'deploy',repository:'example/Orchestrator',
    sourceSha:SHA_V1,applicationId:manifestRaw.id,applicationVersion:manifestRaw.version,environment:'prod',previous:null};
  const run=(configuration,env)=>executeSbaRequest({repoRoot,manifest:manifestRaw,request:{...request,configuration},env,ops});
  const original=buildGeneratedConfig(), canonical={...original,workersSubdomain:'vmjcv666',workerOrigin:'https://orch-prod-hub.vmjcv666.workers.dev'};
  assert.equal((await run(canonical,WRITE_ENV)).errorCode,'ORCH_LOOM_SERVICE_INVALID');
  assert.equal(sent,undefined);
  const env={...WRITE_ENV,NACCOUNT_ORCH_CLIENT_SECRET:'b'.repeat(64)};
  assert.equal(toolEnvironment(env).NACCOUNT_ORCH_CLIENT_SECRET,undefined);
  const result=await run(canonical,env);
  assert.equal(sent.NACCOUNT_ORCH_BINDING_STATUS,'1');
  assert.equal(sent.NACCOUNT_ORCH_CLIENT_ID,'orchestrator-loom-service');
  assert.equal(sent.NACCOUNT_ORCH_CLIENT_SECRET,env.NACCOUNT_ORCH_CLIENT_SECRET);
  assert.equal(JSON.stringify(result).includes(env.NACCOUNT_ORCH_CLIENT_SECRET),false);
  await run(original,env);
  assert.deepEqual(Object.keys(sent),['ORCH_MASTER_SECRET']);
});

test('wrong origin, wrong bucket and a target created while compiling never reach publication', async () => {
  const request = { schemaVersion: 3, taskId: `dc-${'a'.repeat(32)}`, action: 'deploy',
    repository: 'example/Orchestrator', sourceSha: SHA_V1, applicationId: manifestRaw.id,
    applicationVersion: manifestRaw.version, environment: 'prod', configuration: buildGeneratedConfig(), previous: null };
  const run = (configuration, ops) => executeSbaRequest({ repoRoot, manifest: manifestRaw,
    request: { ...request, configuration }, env: WRITE_ENV, ops });
  for (const [changes, code] of [
    [{ workerOrigin: 'https://unrelated.example' }, 'ORCH_ORIGIN_INVALID'],
    [{ snapshotsBucket: 'other-snapshots' }, 'ORCH_TARGET_NOT_INSTANCE_OWNED'],
  ]) {
    assert.equal((await run({ ...request.configuration, ...changes }, {})).errorCode, code);
  }
  const { state, ops } = createMockOps();
  let inventoryReads = 0;
  ops.initialWorkerExists = async () => ++inventoryReads === 2;
  assert.equal((await run(request.configuration, ops)).errorCode, 'ORCH_DEPLOY_TARGET_EXISTS');
  assert.deepEqual(state.publishedWorkers, []);
  assert.deepEqual(toolEnvironment({ PATH: '/bin', ...WRITE_ENV, GITHUB_TOKEN: 'ignored' }),
    { PATH: '/bin', CI: 'true', WRANGLER_SEND_METRICS: 'false', CARGO_TERM_COLOR: 'never' });
  ops.initialWorkerExists = async () => false;
  ops.verifyPublicAndMcpGate = async () => { throw new Error('unavailable'); };
  const unverified = await run(request.configuration, ops);
  validateResult(unverified, request);
  assert.equal(unverified.status, 'deployed-unverified');
  assert.equal(unverified.checks.find(c => c.id === 'service-ready').passed, false);
});

test('R2 initializer requires provider readback, and never replays an uncertain PUT', async () => {
  const run = async (afterWrite, calls) => {
    let rules = [{ id: 'abort', enabled: true, conditions: { prefix: '' },
      abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } } }];
    const driver = createProductionOps({ repoRoot, env: {}, transport: async (url, opts) => {
      assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/orch-prod-snapshots/lifecycle`);
      calls.push(opts.method ?? 'GET');
      if (opts.method === 'PUT') rules = afterWrite(JSON.parse(opts.body).rules);
      return Response.json({ success: true, result: { rules } });
    } });
    await driver.ensureStagingLifecycle({ ...buildGeneratedConfig(), cfToken: 'mock' });
    await driver.ensureStagingLifecycle({ ...buildGeneratedConfig(), cfToken: 'mock' });
  };
  const ok = [];
  await run(rules => rules, ok);
  assert.deepEqual(ok, ['GET', 'PUT', 'GET', 'GET']);
  const lost = [];
  await assert.rejects(run(rules => rules.slice(1), lost), e => e.status === 'unknown' && e.errorCode === 'ORCH_R2_LIFECYCLE_UNCERTAIN');
  assert.deepEqual(lost, ['GET', 'PUT', 'GET']);
});

test('verify cannot certify a working Workers alias if the registered browser origin is still wrong', async () => {
  const configuration = buildGeneratedConfig();
  const request = validateRequest({
    schemaVersion: 3, taskId: `dc-${'b'.repeat(32)}`, action: 'verify',
    repository: 'example/Orchestrator', sourceSha: SHA_V1, applicationId: manifestRaw.id,
    applicationVersion: manifestRaw.version, environment: 'prod', configuration,
    previous: { sourceSha: SHA_V1, applicationVersion: manifestRaw.version },
  }, manifestRaw);
  const calls = [];
  const releaseId=releaseIdFor(request);
  const healthy = { status: 'ok', edition: 'cloudflare_edge', auth: 'naccount', login_configured: true };
  let aliasRelease=releaseId,browserRelease=releaseId;
  let configured = false, browserInboxStatus = 401;
  const ops = createProductionOps({ repoRoot, env: {}, retryDelayMs: 0, transport: async (url, opts) => {
    const { origin, pathname } = new URL(url);
    const browser = origin === 'https://orch.yamiyu.com';
    assert.ok(browser || origin === configuration.workerOrigin);
    assert.equal(opts.method, pathname === '/mcp' ? 'POST' : 'GET');
    assert.equal(opts.headers?.Authorization, undefined);
    assert.equal(opts.headers?.Cookie, undefined);
    calls.push(`${origin}${pathname}`);
    if (pathname === '/v1/health') return Response.json({...healthy,releaseId:browser?browserRelease:aliasRelease});
    if (pathname === '/auth/session') return Response.json({ mode: 'naccount', configured, session: null });
    if (pathname === '/mcp') return new Response(null, { status: 401 });
    assert.equal(pathname, '/v1/task-inbox');
    return new Response(null, { status: browser ? browserInboxStatus : 421 });
  } });
  const run = async () => validateResult(await executeSbaRequest({ repoRoot, manifest: manifestRaw,
    request, env: {}, ops }), request);
  const unconfigured = await run();
  assert.equal(unconfigured.status, 'failed');
  assert.equal(unconfigured.diagnostics.failedStep, 'verify-browser-session');
  configured = true;
  browserInboxStatus = 421;
  const wrongOrigin = await run();
  assert.equal(wrongOrigin.status, 'failed');
  assert.equal(wrongOrigin.diagnostics.failedStep, 'verify-browser-inbox-gate');
  browserInboxStatus = 401;
  assert.ok((await run()).checks.some(c => c.id === 'browser-origin-ready' && c.passed));
  assert.ok(calls.includes(`${configuration.workerOrigin}/v1/task-inbox`));
  assert.ok(calls.includes('https://orch.yamiyu.com/v1/task-inbox'));
  const stale=releaseIdFor({...request,sourceSha:SHA_V2});
  const otherVersion=releaseIdFor({...request,applicationVersion:'0.1.0'});
  const otherInstance=releaseIdFor({...request,configuration:buildGeneratedConfig('other')});
  for(const [alias,browser,step] of [
    [stale,releaseId,'verify-release'],[releaseId,stale,'verify-browser-release'],
    [otherVersion,otherVersion,'verify-release'],[releaseId,undefined,'verify-browser-release'],
    [otherInstance,otherInstance,'verify-release'],
  ]) {
    aliasRelease=alias;browserRelease=browser;
    const result=await run();
    assert.equal(result.status,'failed');
    assert.equal(result.errorCode,'ORCH_RELEASE_MISMATCH');
    assert.equal(result.diagnostics.failedStep,step);
    assert.ok(!JSON.stringify(result).includes(stale));
  }
  const packaged=workerConfig(repoRoot,configuration,releaseId);
  const secondPackaged=workerConfig(repoRoot,configuration,releaseId);
  packaged.vars.MUTATED_TEST_KEY='isolated';
  assert.equal(Object.hasOwn(secondPackaged.vars,'MUTATED_TEST_KEY'),false);
  assert.deepEqual(packaged.define,{__ORCH_RELEASE_ID__:JSON.stringify(releaseId)});
  assert.ok(!Object.hasOwn(packaged.vars,'__ORCH_RELEASE_ID__'));
  assert.equal(Object.hasOwn(packaged,'routes'),false);

  const customDomainCfg={...buildGeneratedConfig('main'),naccountClientId:'orchestrator-hub-spa',workerOrigin:'https://orch.yamiyu.com'};
  const customRelease=releaseIdFor({...request,environment:'main',configuration:customDomainCfg});
  const customPackaged=workerConfig(repoRoot,customDomainCfg,customRelease);
  assert.equal(customPackaged.workers_dev,true);
  assert.deepEqual(customPackaged.routes,[{pattern:'orch.yamiyu.com',custom_domain:true}]);
  const {state:customState,ops:customOps}=createMockOps();
  const customDeployReq=validateRequest({
    schemaVersion:3,taskId:`dc-${'d'.repeat(32)}`,action:'deploy',
    repository:'aiaimimi0920/Orchestrator',sourceSha:SHA_V1,applicationId:manifestRaw.id,
    applicationVersion:manifestRaw.version,environment:'main',configuration:customDomainCfg,previous:null,
  },manifestRaw);
  const customDeployRes=validateResult(await executeSbaRequest({
    repoRoot,manifest:manifestRaw,request:customDeployReq,env:WRITE_ENV,ops:customOps,
  }),customDeployReq);
  assert.equal(customDeployRes.status,'succeeded');
  assert.deepEqual(customState.publishedWorkers,['orch-main-hub']);

  assert.throws(()=>workerConfig(repoRoot,configuration,'invalid'));
  assert.equal(trustedSource(repoRoot,{},request),false);
  assert.equal(trustedSource(repoRoot,{...process.env,SBA_EXECUTE:'1'},request),false);
});

test('malformed 200 bodies and non-OK responses drain streams and map to deterministic SBA codes', async () => {
  const configuration = buildGeneratedConfig('prod');
  const deployReq = validateRequest({
    schemaVersion: 3,
    taskId: `dc-${'c'.repeat(32)}`,
    action: 'deploy',
    repository: 'aiaimimi0920/Orchestrator',
    sourceSha: SHA_V1,
    applicationId: manifestRaw.id,
    applicationVersion: manifestRaw.version,
    environment: 'prod',
    configuration,
    previous: null,
  }, manifestRaw);

  let cancelledNonOk = 0;
  const nonOkOps = createProductionOps({
    repoRoot,
    env: WRITE_ENV,
    retryDelayMs: 0,
    transport: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array([60, 104, 116, 109, 108, 62])); },
      cancel() { cancelledNonOk++; },
    }), { status: 502 }),
  });
  await assert.rejects(
    nonOkOps.verifyAccountSubdomain({ ...configuration, cfToken: 'mock' }),
    e => e.status === 'failed' && e.errorCode === 'ORCH_SUBDOMAIN_UNVERIFIED' && e.providerStatus === 502,
  );
  assert.equal(cancelledNonOk, 1);

  const html200Ops = createProductionOps({
    repoRoot,
    env: WRITE_ENV,
    retryDelayMs: 0,
    transport: async () => new Response('<html>gateway error</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    }),
  });
  const subdomainRes = await executeSbaRequest({
    repoRoot,
    manifest: manifestRaw,
    request: deployReq,
    env: WRITE_ENV,
    ops: {
      ...createMockOps().ops,
      verifyAccountSubdomain: html200Ops.verifyAccountSubdomain,
    },
  });
  validateResult(subdomainRes, deployReq);
  assert.equal(subdomainRes.status, 'failed');
  assert.equal(subdomainRes.errorCode, 'ORCH_SUBDOMAIN_UNVERIFIED');

  await assert.rejects(
    html200Ops.ensureStagingLifecycle({ ...configuration, cfToken: 'mock' }),
    e => e.status === 'failed' && e.errorCode === 'ORCH_R2_LIFECYCLE_UNVERIFIED',
  );
});
