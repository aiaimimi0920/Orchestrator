import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorker, prepareWrangler, releaseIdFor, toolEnvironment, trustedSource, workerConfig } from './worker-package.mjs';
import { cleanupPreview, deleteAndConfirm, inventoryContains, matchesPreviewInventory } from './preview-cleanup.mjs';
import { stagePinnedRelease } from './loom-assets.mjs';
import { isDeepStrictEqual } from 'node:util';
import { effectivePrefix, stagingPlan } from './staging-lifecycle.mjs';
import { recoveryId, matchesFirstPublish, sameEmptyBucket } from './first-publish-recovery.mjs';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const TASK_ID_RE = /^dc-[a-f0-9]{32}$/;
const SHA_RE = /^[a-f0-9]{40}$/;
const IDENT_RE = /^[a-z][a-z0-9-]{1,62}$/;
const ACCT_ID_RE = /^[a-f0-9]{32}$/;

class SbaExecutionAbort extends Error {
  constructor(status, errorCode, failedStep, providerStatus = undefined, providerCode = undefined) {
    super(errorCode);
    this.status = status; // 'failed' | 'unknown'
    this.errorCode = errorCode;
    this.failedStep = failedStep;
    this.providerStatus = providerStatus;
    this.providerCode = providerCode;
  }
}

function compareSemver(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function isHttpsOrigin(urlText) {
  try {
    const u = new URL(urlText);
    return u.protocol === 'https:' && u.origin === urlText && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

function aliasOriginFor(cfg) {
  return `https://${cfg.workerName}.${cfg.workersSubdomain}.workers.dev`;
}

function validatePublicConfiguration(cfg, browserOrigin, defaultClientId) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new SbaExecutionAbort('failed', 'ORCH_CONFIG_INVALID', 'validate-config');
  }
  if (!ACCT_ID_RE.test(cfg.accountId ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_ACCOUNT_ID_INVALID', 'validate-config');
  }
  const effectiveClientId = cfg.naccountClientId ?? defaultClientId;
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(effectiveClientId ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_NACCOUNT_CLIENT_MISSING', 'validate-config');
  }
  if (!IDENT_RE.test(cfg.workerName ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_WORKER_NAME_INVALID', 'validate-config');
  }
  if (!IDENT_RE.test(cfg.snapshotsBucket ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_BUCKET_NAME_INVALID', 'validate-config');
  }
  const aliasOrigin = aliasOriginFor(cfg);
  if (!isHttpsOrigin(cfg.workerOrigin ?? '') ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(cfg.workersSubdomain ?? '') ||
      (cfg.workerOrigin !== aliasOrigin && cfg.workerOrigin !== browserOrigin)) {
    throw new SbaExecutionAbort('failed', 'ORCH_ORIGIN_INVALID', 'validate-config');
  }
}

function validateIncomingRequest(request, manifest, browserOrigin, defaultClientId) {
  if (!request || typeof request !== 'object') {
    throw new SbaExecutionAbort('failed', 'ORCH_REQUEST_INVALID', 'validate-request');
  }
  if (
    request.schemaVersion !== 3 ||
    request.applicationId !== manifest.id ||
    request.applicationVersion !== manifest.version ||
    !TASK_ID_RE.test(request.taskId ?? '') ||
    !SHA_RE.test(request.sourceSha ?? '') ||
    !IDENT_RE.test(request.environment ?? '')
  ) {
    throw new SbaExecutionAbort('failed', 'ORCH_IDENTITY_MISMATCH', 'validate-request');
  }
  if (!Object.hasOwn(manifest.actions, request.action)) {
    throw new SbaExecutionAbort('failed', 'ORCH_ACTION_UNSUPPORTED', 'validate-request');
  }
  if (request.action === 'deploy') {
    if (request.previous !== null) {
      throw new SbaExecutionAbort('failed', 'ORCH_PREVIOUS_MUST_BE_NULL', 'validate-request');
    }
  } else {
    if (!request.previous || !SHA_RE.test(request.previous.sourceSha ?? '')) {
      throw new SbaExecutionAbort('failed', 'ORCH_PREVIOUS_INVALID', 'validate-request');
    }
    const cmp = compareSemver(request.applicationVersion, request.previous.applicationVersion);
    if (['update', 'preview', 'repair'].includes(request.action)) {
      if (cmp <= 0 || request.sourceSha === request.previous.sourceSha) {
        throw new SbaExecutionAbort('failed', 'ORCH_VERSION_NOT_INCREMENTED', 'validate-request');
      }
    } else if (['verify', 'destroy-preview'].includes(request.action)) {
      if (cmp !== 0 || request.sourceSha !== request.previous.sourceSha) {
        throw new SbaExecutionAbort('failed', 'ORCH_VERIFY_VERSION_MISMATCH', 'validate-request');
      }
    }
  }
  validatePublicConfiguration(request.configuration, browserOrigin, defaultClientId);
  if (['deploy', 'update'].includes(request.action) &&
      (request.configuration.snapshotsBucket !== `orch-${request.environment}-snapshots` ||
       request.configuration.workerName !== `orch-${request.environment}-hub`)) {
    throw new SbaExecutionAbort('failed', 'ORCH_TARGET_NOT_INSTANCE_OWNED', 'validate-config');
  }
}

function requireWriteSecrets(env) {
  const cfToken = env.ORCH_CLOUDFLARE_API_TOKEN;
  const masterSecret = env.ORCH_MASTER_SECRET;
  if (
    typeof cfToken !== 'string' || !cfToken.trim() || cfToken === 'verification-not-applicable' ||
    typeof masterSecret !== 'string' || masterSecret.trim().length < 12 || masterSecret === 'verification-not-applicable'
  ) {
    throw new SbaExecutionAbort('failed', 'ORCH_SECRETS_MISSING_OR_WEAK', 'validate-secrets');
  }
  return { cfToken, masterSecret };
}

/**
 * Bounded, redirect-blocking HTTPS fetch wrapper preventing hung sockets or credential-leaking redirects.
 */
function safeFetch(url, options = {}, timeoutMs = 30_000) {
  return fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function drainBody(resp) {
  try {
    await resp?.body?.cancel();
  } catch {
    // Ignore stream cancellation errors when closing unread responses.
  }
}

async function readJsonOrNull(resp) {
  if (!resp?.ok) {
    await drainBody(resp);
    return null;
  }
  try {
    return await resp.json();
  } catch {
    return null;
  }
}

/**
 * Default real production adapter using Cloudflare REST API, Wrangler/worker-build, and HTTPS fetch.
 * Tests inject a deterministic mock adapter explicitly without touching live cloud resources.
 */
export function createProductionOps({ repoRoot, env, transport = safeFetch, retryDelayMs = 1500 }) {
  return {
    sameEmptyBucket: (request, token) => sameEmptyBucket(request, token, transport),
    async initialWorkerExists({ accountId, workerName, cfToken }) {
      const resp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/scripts`, {
        headers: { Authorization: `Bearer ${cfToken}` },
      });
      try {
        return await inventoryContains(resp,'worker',workerName);
      } catch {
        throw new SbaExecutionAbort('failed', 'ORCH_WORKER_INVENTORY_UNVERIFIED', 'verify-new-target', resp.status);
      }
    },
    async verifyAccountSubdomain({ accountId, workersSubdomain, cfToken }) {
      const resp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/subdomain`,
        { headers: { Authorization: `Bearer ${cfToken}` } });
      const body = await readJsonOrNull(resp);
      if (body?.success !== true || body.result?.subdomain !== workersSubdomain) {
        throw new SbaExecutionAbort('failed', 'ORCH_SUBDOMAIN_UNVERIFIED', 'verify-account-origin', resp.status);
      }
    },
    async snapshotUpdateState({ accountId, workerName, snapshotsBucket, cfToken }) {
      const headers = { Authorization: `Bearer ${cfToken}` };
      const settingsResp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/scripts/${workerName}/settings`, { headers });
      const settingsBody = await readJsonOrNull(settingsResp);
      const bindings = settingsBody?.result?.bindings;
      if (settingsBody?.success !== true || !Array.isArray(bindings)) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_TARGET_UNVERIFIED', 'verify-existing-target', settingsResp.status);
      }
      const r2Binding = bindings.find(b => b?.name === 'SNAPSHOT_BUCKET' && b?.type === 'r2_bucket');
      const doBinding = bindings.find(b => b?.name === 'HUB_COORDINATOR' && b?.type === 'durable_object_namespace');
      if (r2Binding?.bucket_name !== snapshotsBucket || doBinding?.class_name !== 'HubCoordinatorDo') {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_TARGET_UNVERIFIED', 'verify-existing-target');
      }

      const bucketUrl = `${CF_API_BASE}/accounts/${accountId}/r2/buckets/${snapshotsBucket}`;
      const infoResp = await transport(bucketUrl, { headers });
      const infoBody = await readJsonOrNull(infoResp);
      const creationDate = infoBody?.result?.creation_date;
      if (infoBody?.success !== true || infoBody.result?.name !== snapshotsBucket || typeof creationDate !== 'string' || !creationDate) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup', infoResp.status);
      }

      const listResp = await transport(`${bucketUrl}/objects?per_page=1000`, { headers });
      const listBody = await readJsonOrNull(listResp);
      const items = listBody?.result;
      const listInfo = listBody?.result_info;
      if (listBody?.success !== true || !Array.isArray(items) || items.length > 1000 ||
          (listInfo !== undefined && (listInfo?.is_truncated || listInfo?.cursor))) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup', listResp.status);
      }

      const durableObjects = items.filter(obj => typeof obj?.key === 'string' && !obj.key.startsWith('orch-staging/'));
      if (durableObjects.some(obj => !Number.isSafeInteger(obj.size) || obj.size < 0 || typeof obj.etag !== 'string')) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup');
      }
      const totalBytes = durableObjects.reduce((acc, obj) => acc + obj.size, 0);
      if (totalBytes > 64 * 1024 * 1024) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup');
      }

      const backupDir = mkdtempSync(join(tmpdir(), 'orch-sba-backup-'));
      const objectRecords = [];
      for (let i = 0; i < durableObjects.length; i++) {
        const obj = durableObjects[i];
        const objResp = await transport(`${bucketUrl}/objects/${encodeURIComponent(obj.key)}`, { headers });
        if (!objResp.ok) {
          await drainBody(objResp);
          rmSync(backupDir, { recursive: true, force: true });
          throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup', objResp.status);
        }
        const raw = Buffer.from(await objResp.arrayBuffer());
        if (raw.byteLength !== obj.size) {
          rmSync(backupDir, { recursive: true, force: true });
          throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_BACKUP_FAILED', 'snapshot-r2-backup');
        }
        const sha256 = createHash('sha256').update(raw).digest('hex');
        writeFileSync(join(backupDir, `object-${i}.bin`), raw, { mode: 0o600 });
        objectRecords.push({ key: obj.key, size: obj.size, etag: obj.etag, sha256 });
      }
      const witness = {
        workerName,
        snapshotsBucket,
        bucketCreatedAt: creationDate,
        objects: objectRecords.sort((a, b) => a.key.localeCompare(b.key)),
      };
      writeFileSync(join(backupDir, 'witness.json'), JSON.stringify(witness, null, 2), { mode: 0o600 });
      return { witness, backupDir };
    },
    async verifyUpdatePreservation({ accountId, workerName, snapshotsBucket, cfToken, witness, backupDir }) {
      const headers = { Authorization: `Bearer ${cfToken}` };
      try {
        const settingsResp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/scripts/${workerName}/settings`, { headers });
        const settingsBody = await readJsonOrNull(settingsResp);
        const bindings = settingsBody?.result?.bindings;
        if (settingsBody?.success !== true || !Array.isArray(bindings)) {
          throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved', settingsResp.status);
        }
        const r2Binding = bindings.find(b => b?.name === 'SNAPSHOT_BUCKET' && b?.type === 'r2_bucket');
        const requiredDos = [
          ['HUB_COORDINATOR', 'HubCoordinatorDo'],
          ['ACCOUNT_HUB', 'AccountHub'],
          ['BROWSER_GRANT', 'BrowserGrant'],
        ];
        if (r2Binding?.bucket_name !== snapshotsBucket ||
            !requiredDos.every(([name, cls]) => bindings.some(b => b?.name === name && b?.type === 'durable_object_namespace' && b?.class_name === cls))) {
          throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved');
        }

        const bucketUrl = `${CF_API_BASE}/accounts/${accountId}/r2/buckets/${snapshotsBucket}`;
        const infoResp = await transport(bucketUrl, { headers });
        const infoBody = await readJsonOrNull(infoResp);
        if (infoBody?.success !== true || infoBody.result?.name !== snapshotsBucket ||
            infoBody.result?.creation_date !== witness.bucketCreatedAt) {
          throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved', infoResp.status);
        }

        const listResp = await transport(`${bucketUrl}/objects?per_page=1000`, { headers });
        const listBody = await readJsonOrNull(listResp);
        const items = listBody?.result;
        const listInfo = listBody?.result_info;
        if (listBody?.success !== true || !Array.isArray(items) ||
            (listInfo !== undefined && (listInfo?.is_truncated || listInfo?.cursor))) {
          throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved', listResp.status);
        }
        const byKey = new Map(items.filter(o => typeof o?.key === 'string').map(o => [o.key, o]));
        for (const expected of witness.objects) {
          const actual = byKey.get(expected.key);
          if (!actual || actual.size !== expected.size || actual.etag !== expected.etag) {
            throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved');
          }
        }
        if (backupDir) rmSync(backupDir, { recursive: true, force: true });
      } catch (err) {
        if (err instanceof SbaExecutionAbort) throw err;
        throw new SbaExecutionAbort('unknown', 'ORCH_UPDATE_PRESERVATION_UNCERTAIN', 'verify-data-preserved');
      }
    },
    async ensureStagingLifecycle({ accountId, snapshotsBucket, cfToken }) {
      const url = `${CF_API_BASE}/accounts/${accountId}/r2/buckets/${snapshotsBucket}/lifecycle`;
      const headers = { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' };
      const read = async () => {
        const resp = await transport(url, { headers });
        const value = await readJsonOrNull(resp);
        if (value?.success !== true || !Array.isArray(value.result?.rules)) {
          throw new SbaExecutionAbort('failed', 'ORCH_R2_LIFECYCLE_UNVERIFIED', 'read-r2-lifecycle', resp.status);
        }
        return value.result.rules;
      };
      const plan = stagingPlan(await read());
      if (plan === 'ready') return;
      if (plan === 'conflict') throw new SbaExecutionAbort('failed', 'ORCH_R2_LIFECYCLE_UNVERIFIED', 'verify-r2-lifecycle');
      try {
        // GET may omit the default prefix. Send the documented explicit spelling
        // on PUT and compare equivalently on readback; retain every other field.
        const comparable = r => ({ ...r, conditions: { prefix: effectivePrefix(r) } });
        const resp = await transport(url, { method: 'PUT', headers, body: JSON.stringify({ rules: plan.map(comparable) }) });
        const putBody = await readJsonOrNull(resp);
        if (putBody?.success !== true) throw new Error();
        const actual = await read();
        if (stagingPlan(actual) !== 'ready' || actual.length !== plan.length || !plan.every(r =>
          actual.some(a => isDeepStrictEqual(comparable(r), comparable(a))))) throw new Error();
      } catch {
        throw new SbaExecutionAbort('unknown', 'ORCH_R2_LIFECYCLE_UNCERTAIN', 'set-r2-lifecycle');
      }
    },
    async buildAndPublishWorker({ configuration, cfToken, secretsMap, beforePublish, releaseId }) {
      if (typeof releaseId!=='string' || !/^[a-f0-9]{64}$/.test(releaseId))
        throw new SbaExecutionAbort('failed','ORCH_IDENTITY_MISMATCH','build-worker');
      const tempDir = mkdtempSync(join(tmpdir(), 'orch-sba-deploy-'));
      const buildEnv = toolEnvironment(env);
      const options = { cwd: repoRoot, env: buildEnv, stdio: 'ignore', timeout: 600_000 };
      try {
        const generatedWranglerPath = join(tempDir, 'wrangler.deploy.json');
        const args = ['deploy', '--config', generatedWranglerPath];
        let wrangler;
        try {
          const config=workerConfig(repoRoot, configuration, releaseId);
          buildWorker(repoRoot, buildEnv,{config,dir:tempDir});
          if (secretsMap.NACCOUNT_ORCH_BINDING_STATUS === '1') await stagePinnedRelease(config);
          wrangler = prepareWrangler(repoRoot, buildEnv);
          writeFileSync(generatedWranglerPath, JSON.stringify(config));
          execFileSync(process.execPath, [wrangler, ...args, '--dry-run', '--outdir', join(tempDir, 'dry-run')], options);
        } catch {
          throw new SbaExecutionAbort('failed', 'ORCH_WASM_BUILD_FAILED', 'build-worker');
        }

        const secretPath = join(tempDir, 'secrets.json');
        writeFileSync(secretPath, JSON.stringify(secretsMap), { mode: 0o600, flag: 'wx' });
        await beforePublish();
        try {
          execFileSync(process.execPath, [wrangler, ...args, '--secrets-file', secretPath, '--strict'], {
            ...options, env: { ...buildEnv, CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: configuration.accountId } });
        } catch {
          throw new SbaExecutionAbort('unknown', 'ORCH_WORKER_PUBLISH_UNCERTAIN', 'publish-worker');
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },

    async verifyPublicAndMcpGate({ originUrl, browserOrigin, releaseId, published = false }) {
      if (typeof releaseId!=='string' || !/^[a-f0-9]{64}$/.test(releaseId) ||
          (!isHttpsOrigin(browserOrigin) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(browserOrigin)) ||
          (originUrl===browserOrigin && isHttpsOrigin(originUrl))) {
        throw new SbaExecutionAbort('failed','ORCH_IDENTITY_MISMATCH','verify-target');
      }
      async function probe(origin, browser) {
        const prefix = browser ? 'verify-browser-' : 'verify-';
        const get = async (path, step, method = 'GET', status = 200) => {
          const options = method === 'POST'
            ? { method, headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }) }
            : { method };
          const code = step === 'mcp-gate' && !browser ? 'ORCH_MCP_AUTH_NOT_ENFORCED' : 'ORCH_POSTCHECK_FAILED';
          let res;
          try { res = await transport(`${origin}${path}`, options, 15_000); }
          catch { throw new SbaExecutionAbort('failed', code, prefix + step); }
          if (res.status !== status) {
            await drainBody(res);
            throw new SbaExecutionAbort('failed', code, prefix + step, res.status);
          }
          return res;
        };
        const health = await (await get('/v1/health', 'health')).json().catch(() => null);
        if (health?.status !== 'ok' || health.edition !== 'cloudflare_edge' || health.auth !== 'naccount' ||
            health.login_configured !== true || 'nodes_total' in health || 'nodes_online' in health) {
          throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', prefix + 'health');
        }
        if (health.releaseId !== releaseId) {
          throw new SbaExecutionAbort('failed', 'ORCH_RELEASE_MISMATCH', prefix + 'release');
        }
        await drainBody(await get('/mcp', 'mcp-gate', 'POST', 401));
        if (browser) {
          const state = await (await get('/auth/session', 'session')).json().catch(() => null);
          if (state?.mode !== 'naccount' || state.configured !== true || state.session !== null) {
            throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', prefix + 'session');
          }
        }
        // Alias must refuse the browser origin; the registered host must refuse the missing session.
        await drainBody(await get('/v1/task-inbox', 'inbox-gate', 'GET', browser ? 401 : 421));
      }
      const maxAttempts = published ? 12 : 3;
      let lastAbort = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0 && retryDelayMs > 0) {
          await new Promise(r => setTimeout(r, retryDelayMs));
        }
        try {
          if (originUrl !== browserOrigin) await probe(originUrl, false);
          await probe(browserOrigin, true);
          return;
        } catch (err) {
          lastAbort = err instanceof SbaExecutionAbort
            ? err
            : new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-health');
        }
      }
      throw lastAbort;
    },

    async deletePreviewResource({ row, cfToken }) {
      return deleteAndConfirm(row,cfToken,CF_API_BASE,transport);
    },
  };
}

export async function executeSbaRequest({ repoRoot, manifest, request, env, ops = null }) {
  const startedAt = Date.now();
  const checks = [];
  const recordCheck = (id, passed, stepStart) => {
    checks.push({
      id,
      passed,
      durationMs: Math.max(0, Math.min(3_600_000, Date.now() - stepStart)),
    });
  };

  const baseResult = () => ({
    schemaVersion: request?.schemaVersion ?? 3,
    taskId: request?.taskId ?? '',
    action: request?.action ?? '',
    sourceSha: request?.sourceSha ?? '',
    applicationVersion: request?.applicationVersion ?? '',
  });

  const driver = ops ?? createProductionOps({ repoRoot, env });

  try {
    let t0 = Date.now();
    const baseVars = workerConfig(repoRoot, {}).vars;
    const browserOrigin = baseVars.ORCH_APP_ORIGIN;
    const defaultClientId = baseVars.NACCOUNT_CLIENT_ID;
    validateIncomingRequest(request, manifest, browserOrigin, defaultClientId);
    recordCheck('request-validated', true, t0);

    // Preview isolation and unverified repairs remain refused before any provider call.
    const unavailable = {
      preview: 'ORCH_PREVIEW_MIGRATION_UNSUPPORTED',
      repair: 'ORCH_REPAIR_BASELINE_UNAVAILABLE',
    };
    const recovery = request.action === 'repair' && request.context?.repairId === recoveryId &&
      matchesFirstPublish(request);
    if (!recovery && Object.hasOwn(unavailable, request.action)) {
      throw new SbaExecutionAbort('failed', unavailable[request.action], 'check-recovery-capability');
    }

    const cfg = request.configuration;
    const releaseId = releaseIdFor(request, repoRoot);
    const originUrl = aliasOriginFor(cfg);
    const verifyService = published => driver.verifyPublicAndMcpGate({
      originUrl, browserOrigin, published, releaseId,
    });

    if (request.action === 'verify') {
      t0 = Date.now();
      await verifyService(false);
      recordCheck('release-identity-matched', true, t0);
      recordCheck('health-endpoint-ready', true, t0);
      recordCheck('mcp-auth-enforced', true, t0);
      recordCheck('browser-origin-ready', true, t0);
      return {
        ...baseResult(),
        status: 'succeeded',
        checks,
      };
    }

    const { cfToken, masterSecret } = requireWriteSecrets(env);
    const secretsMap = { ORCH_MASTER_SECRET: masterSecret };
    if (cfg.workerName === 'orch-prod-hub' && cfg.workersSubdomain === 'vmjcv666' &&
        browserOrigin === 'https://orch.yamiyu.com' && ['deploy','update'].includes(request.action)) {
      const service = env.NACCOUNT_ORCH_CLIENT_SECRET;
      if (typeof service !== 'string' || !/^[a-f0-9]{64}$/.test(service) ||
          [masterSecret, cfToken, env.ORCH_ADMIN_TOKEN].includes(service))
        throw new SbaExecutionAbort('failed','ORCH_LOOM_SERVICE_INVALID','validate-secrets');
      Object.assign(secretsMap, { NACCOUNT_ORCH_CLIENT_SECRET: service,
        NACCOUNT_ORCH_CLIENT_ID: 'orchestrator-loom-service', NACCOUNT_ORCH_BINDING_STATUS: '1' });
    }
    if (!ops && !trustedSource(repoRoot, env, request)) {
      throw new SbaExecutionAbort('failed','ORCH_SOURCE_UNVERIFIED','verify-checkout');
    }

    if (request.action === 'update') {
      t0 = Date.now();
      await driver.verifyAccountSubdomain({ ...cfg, cfToken });
      if (!(await driver.initialWorkerExists({ accountId: cfg.accountId, workerName: cfg.workerName, cfToken }))) {
        throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_TARGET_UNVERIFIED', 'verify-existing-target');
      }
      recordCheck('preflight-verified', true, t0);

      t0 = Date.now();
      const { witness, backupDir } = await driver.snapshotUpdateState({ ...cfg, cfToken });
      recordCheck('backup-created', true, t0);

      try {
        t0 = Date.now();
        await driver.buildAndPublishWorker({
          configuration: cfg,
          releaseId,
          cfToken,
          beforePublish: async () => {
            if (!(await driver.initialWorkerExists({ accountId: cfg.accountId, workerName: cfg.workerName, cfToken }))) {
              throw new SbaExecutionAbort('failed', 'ORCH_UPDATE_TARGET_UNVERIFIED', 'verify-existing-target');
            }
            await driver.ensureStagingLifecycle({ ...cfg, cfToken });
          },
          secretsMap,
        });
        recordCheck('worker-published', true, t0);

        t0 = Date.now();
        await driver.verifyUpdatePreservation({ ...cfg, cfToken, witness, backupDir });
        recordCheck('data-preserved', true, t0);
      } finally {
        if (backupDir) rmSync(backupDir, { recursive: true, force: true });
      }

      t0 = Date.now();
      try {
        await verifyService(true);
      } catch (err) {
        recordCheck('service-ready', false, t0);
        throw new SbaExecutionAbort('deployed-unverified', 'ORCH_POSTCHECK_FAILED', err.failedStep ?? 'verify-service', err.providerStatus);
      }
      recordCheck('release-identity-matched', true, t0);
      recordCheck('service-ready', true, t0);

      return {
        ...baseResult(),
        status: 'succeeded',
        checks,
      };
    }

    if (request.action === 'deploy' || recovery) {
      t0 = Date.now();
      const requireBaseline = async (published = false) => {
        if (!recovery) return;
        let verified = false;
        try { verified = await driver.sameEmptyBucket(request, cfToken); } catch { /* fail closed */ }
        if (!verified) throw new SbaExecutionAbort(published ? 'unknown' : 'failed',
          'ORCH_REPAIR_BASELINE_UNAVAILABLE', 'verify-original-empty-bucket');
      };
      const verifyNewTarget = async () => {
        if (await driver.initialWorkerExists({ accountId: cfg.accountId, workerName: cfg.workerName, cfToken })) {
          throw new SbaExecutionAbort('failed', 'ORCH_DEPLOY_TARGET_EXISTS', 'verify-new-target');
        }
      };
      await driver.verifyAccountSubdomain({ ...cfg, cfToken });
      await verifyNewTarget();
      await requireBaseline();
      recordCheck('preflight-verified', true, t0);

      t0 = Date.now();
      await driver.buildAndPublishWorker({
        configuration: cfg,
        releaseId,
        cfToken,
        beforePublish: async () => {
          await verifyNewTarget();
          await requireBaseline();
          await driver.ensureStagingLifecycle({ ...cfg, cfToken });
        },
        secretsMap,
      });
      recordCheck('worker-published', true, t0);

      t0 = Date.now();
      try {
        await verifyService(true);
      } catch (err) {
        recordCheck('service-ready', false, t0);
        throw new SbaExecutionAbort(recovery ? 'unknown' : 'deployed-unverified', 'ORCH_POSTCHECK_FAILED', err.failedStep ?? 'verify-service', err.providerStatus);
      }
      recordCheck('release-identity-matched', true, t0);
      recordCheck('service-ready', true, t0);
      if (recovery) {
        t0 = Date.now();
        await requireBaseline(true);
        recordCheck('unchanged-resources-verified', true, t0);
        recordCheck('data-preserved', true, t0);
        recordCheck('repair-completed', true, startedAt);
      }

      return {
        ...baseResult(),
        status: 'succeeded',
        checks,
      };
    }

    if (request.action === 'destroy-preview') {
      const ctx = request.context;
      if (!matchesPreviewInventory(request)) {
        throw new SbaExecutionAbort('failed', 'ORCH_DESTROY_CONTEXT_INVALID', 'validate-destroy');
      }
      t0 = Date.now();
      const lifecycleResources = await cleanupPreview(ctx.resources, driver, cfToken);
      const allClean = lifecycleResources.every(r => r.status === 'removed' || r.status === 'absent');
      recordCheck('preview-resources-cleaned', allClean, t0);

      if (!allClean) {
        return {
          ...baseResult(),
          status: lifecycleResources.some(r => r.status === 'unknown') ? 'unknown' : 'failed',
          checks,
          errorCode: 'ORCH_PREVIEW_CLEANUP_INCOMPLETE',
          lifecycle: { resources: lifecycleResources },
        };
      }
      return {
        ...baseResult(),
        status: 'succeeded',
        checks,
        lifecycle: { resources: lifecycleResources },
      };
    }

    throw new SbaExecutionAbort('failed', 'ORCH_ACTION_UNHANDLED', 'dispatch-action');
  } catch (err) {
    const durationMs = Math.max(0, Math.min(3_600_000, Date.now() - startedAt));
    if (err instanceof SbaExecutionAbort) {
      const diagnostics = { failedStep: err.failedStep, durationMs };
      if (Number.isSafeInteger(err.providerStatus)) {
        diagnostics.providerStatus = err.providerStatus;
      }
      if (err.providerCode !== undefined) {
        diagnostics.providerCode = err.providerCode;
      }
      return {
        ...baseResult(),
        status: err.status,
        checks,
        errorCode: err.errorCode,
        diagnostics,
      };
    }
    return {
      ...baseResult(),
      status: 'failed',
      checks,
      errorCode: 'ORCH_UNEXPECTED_EXECUTION_ERROR',
      diagnostics: { failedStep: 'unhandled-error', durationMs },
    };
  }
}
