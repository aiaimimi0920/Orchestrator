import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWorker, prepareWrangler, toolEnvironment, workerConfig } from './worker-package.mjs';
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

function validatePublicConfiguration(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new SbaExecutionAbort('failed', 'ORCH_CONFIG_INVALID', 'validate-config');
  }
  if (!ACCT_ID_RE.test(cfg.accountId ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_ACCOUNT_ID_INVALID', 'validate-config');
  }
  if (!IDENT_RE.test(cfg.workerName ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_WORKER_NAME_INVALID', 'validate-config');
  }
  if (!IDENT_RE.test(cfg.snapshotsBucket ?? '')) {
    throw new SbaExecutionAbort('failed', 'ORCH_BUCKET_NAME_INVALID', 'validate-config');
  }
  if (!isHttpsOrigin(cfg.workerOrigin ?? '') ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(cfg.workersSubdomain ?? '') ||
      cfg.workerOrigin !== `https://${cfg.workerName}.${cfg.workersSubdomain}.workers.dev`) {
    throw new SbaExecutionAbort('failed', 'ORCH_ORIGIN_INVALID', 'validate-config');
  }
}

function validateIncomingRequest(request, manifest) {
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
  validatePublicConfiguration(request.configuration);
  if (request.action === 'deploy' &&
      (request.configuration.snapshotsBucket !== `orch-${request.environment}-snapshots` ||
       request.configuration.workerName !== `orch-${request.environment}-hub`)) {
    throw new SbaExecutionAbort('failed', 'ORCH_TARGET_NOT_INSTANCE_OWNED', 'validate-config');
  }
}

function requireWriteSecrets(env) {
  const cfToken = env.ORCH_CLOUDFLARE_API_TOKEN;
  const adminToken = env.ORCH_ADMIN_TOKEN;
  const masterSecret = env.ORCH_MASTER_SECRET;
  if (
    typeof cfToken !== 'string' || !cfToken.trim() || cfToken === 'verification-not-applicable' ||
    typeof adminToken !== 'string' || adminToken.trim().length < 12 || adminToken === 'verification-not-applicable' ||
    typeof masterSecret !== 'string' || masterSecret.trim().length < 12 || masterSecret === 'verification-not-applicable'
  ) {
    throw new SbaExecutionAbort('failed', 'ORCH_SECRETS_MISSING_OR_WEAK', 'validate-secrets');
  }
  return { cfToken, adminToken, masterSecret };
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

/**
 * Default real production adapter using Cloudflare REST API, Wrangler/worker-build, and HTTPS fetch.
 * Tests inject a deterministic mock adapter explicitly without touching live cloud resources.
 */
export function createProductionOps({ repoRoot, env, transport = safeFetch }) {
  return {
    sameEmptyBucket: (request, token) => sameEmptyBucket(request, token, transport),
    async initialWorkerExists({ accountId, workerName, cfToken }) {
      const resp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/scripts`, {
        headers: { Authorization: `Bearer ${cfToken}` },
      });
      const body = resp.ok ? await resp.json() : null;
      if (body?.success !== true || !Array.isArray(body.result) ||
          body.result.some(w => typeof w?.id !== 'string') ||
          (body.result_info && ((body.result_info.total_pages ?? 1) > 1 ||
            (body.result_info.total_count ?? body.result.length) !== body.result.length))) {
        throw new SbaExecutionAbort('failed', 'ORCH_WORKER_INVENTORY_UNVERIFIED', 'verify-new-target', resp.status);
      }
      return body.result.some(w => w.id === workerName);
    },
    async verifyAccountSubdomain({ accountId, workersSubdomain, cfToken }) {
      const resp = await transport(`${CF_API_BASE}/accounts/${accountId}/workers/subdomain`,
        { headers: { Authorization: `Bearer ${cfToken}` } });
      const body = resp.ok ? await resp.json() : null;
      if (body?.success !== true || body.result?.subdomain !== workersSubdomain) {
        throw new SbaExecutionAbort('failed', 'ORCH_SUBDOMAIN_UNVERIFIED', 'verify-account-origin', resp.status);
      }
    },
    async ensureStagingLifecycle({ accountId, snapshotsBucket, cfToken }) {
      const url = `${CF_API_BASE}/accounts/${accountId}/r2/buckets/${snapshotsBucket}/lifecycle`;
      const headers = { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' };
      const read = async () => {
        const resp = await transport(url, { headers });
        const value = resp.ok ? await resp.json() : null;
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
        if (!resp.ok || (await resp.json()).success !== true) throw new Error();
        const actual = await read();
        if (stagingPlan(actual) !== 'ready' || actual.length !== plan.length || !plan.every(r =>
          actual.some(a => isDeepStrictEqual(comparable(r), comparable(a))))) throw new Error();
      } catch {
        throw new SbaExecutionAbort('unknown', 'ORCH_R2_LIFECYCLE_UNCERTAIN', 'set-r2-lifecycle');
      }
    },
    async buildAndPublishWorker({ configuration, cfToken, secretsMap, beforePublish }) {
      const tempDir = mkdtempSync(join(tmpdir(), 'orch-sba-deploy-'));
      const buildEnv = toolEnvironment(env);
      const options = { cwd: repoRoot, env: buildEnv, stdio: 'ignore', timeout: 600_000 };
      try {
        const generatedWranglerPath = join(tempDir, 'wrangler.deploy.json');
        const args = ['deploy', '--config', generatedWranglerPath];
        let wrangler;
        try {
          buildWorker(repoRoot, buildEnv);
          wrangler = prepareWrangler(repoRoot, buildEnv);
          writeFileSync(generatedWranglerPath, JSON.stringify(workerConfig(repoRoot, configuration)));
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

    async verifyPublicAndMcpGate({ originUrl, adminToken = null }) {
      const maxAttempts = adminToken && adminToken !== 'verification-not-applicable' ? 5 : 2;
      let lastAbort = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) {
          await new Promise(r => setTimeout(r, 1500));
        }
        try {
          const healthResp = await transport(`${originUrl}/v1/health`, { method: 'GET' }, 15_000);
          if (healthResp.status !== 200) {
            throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-health', healthResp.status);
          }
          const health = await healthResp.json();
          if (health?.status !== 'ok' || health.edition !== 'cloudflare_edge' || health.mcp_endpoint !== '/mcp' ||
              !Number.isSafeInteger(health.nodes_total) || !Number.isSafeInteger(health.nodes_online) ||
              health.nodes_online < 0 || health.nodes_online > health.nodes_total) {
            throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-health');
          }

          // Unauthenticated MCP call MUST be rejected with 401 (fail-closed auth check)
          const unauthResp = await transport(`${originUrl}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
          }, 15_000);
          if (unauthResp.status !== 401) {
            throw new SbaExecutionAbort('failed', 'ORCH_MCP_AUTH_NOT_ENFORCED', 'verify-mcp-gate', unauthResp.status);
          }

          // When real adminToken is available (deploy / update / preview / repair), verify authenticated MCP tools/list!
          if (adminToken && adminToken !== 'verification-not-applicable') {
            const mcpResp = await transport(`${originUrl}/mcp`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${adminToken}`,
              },
              body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
            }, 15_000);
            if (mcpResp.status !== 200) {
              throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-mcp-tools', mcpResp.status);
            }
            const rpc = await mcpResp.json();
            if (rpc?.jsonrpc !== '2.0' || rpc.id !== 2 || !Array.isArray(rpc.result?.tools) ||
                !rpc.result.tools.some(tool => tool?.name === 'nodes_list')) {
              throw new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-mcp-tools');
            }
          }
          return health;
        } catch (err) {
          lastAbort = err instanceof SbaExecutionAbort
            ? err
            : new SbaExecutionAbort('failed', 'ORCH_POSTCHECK_FAILED', 'verify-health');
        }
      }
      throw lastAbort;
    },

    async deletePreviewResource({ row, cfToken }) {
      if (row.kind === 'worker') {
        const resp = await transport(
          `${CF_API_BASE}/accounts/${row.accountId}/workers/scripts/${row.remoteId}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${cfToken}` } }
        );
        if (resp.status === 404) return 'absent';
        if (resp.ok) return 'removed';
        return 'failed';
      }
      if (row.kind === 'r2') {
        const resp = await transport(
          `${CF_API_BASE}/accounts/${row.accountId}/r2/buckets/${row.remoteId}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${cfToken}` } }
        );
        if (resp.status === 404) return 'absent';
        if (resp.ok) return 'removed';
        return 'failed';
      }
      if (row.kind === 'domain') {
        // workers.dev preview origin disappears automatically when the preview Worker script is removed
        return 'removed';
      }
      return 'unknown';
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
    validateIncomingRequest(request, manifest);
    recordCheck('request-validated', true, t0);

    // Inventory and health checks are not a restorable backup, a verified migration,
    // or a baseline tied to the parent operation. Refuse before any provider call.
    const unavailable = {
      update: 'ORCH_UPDATE_RESTORE_UNSUPPORTED',
      preview: 'ORCH_PREVIEW_MIGRATION_UNSUPPORTED',
      repair: 'ORCH_REPAIR_BASELINE_UNAVAILABLE',
    };
    const recovery = request.action === 'repair' && request.context?.repairId === recoveryId &&
      matchesFirstPublish(request);
    if (!recovery && Object.hasOwn(unavailable, request.action)) {
      throw new SbaExecutionAbort('failed', unavailable[request.action], 'check-recovery-capability');
    }

    const cfg = request.configuration;

    if (request.action === 'verify') {
      t0 = Date.now();
      await driver.verifyPublicAndMcpGate({ originUrl: cfg.workerOrigin, adminToken: null });
      recordCheck('health-endpoint-ready', true, t0);
      recordCheck('mcp-auth-enforced', true, t0);
      return {
        ...baseResult(),
        status: 'succeeded',
        checks,
      };
    }

    const { cfToken, adminToken, masterSecret } = requireWriteSecrets(env);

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
        cfToken,
        beforePublish: async () => {
          await verifyNewTarget();
          await requireBaseline();
          await driver.ensureStagingLifecycle({ ...cfg, cfToken });
        },
        secretsMap: {
          ORCH_ADMIN_TOKEN: adminToken,
          ORCH_MASTER_SECRET: masterSecret,
        },
      });
      recordCheck('worker-published', true, t0);

      t0 = Date.now();
      try {
        await driver.verifyPublicAndMcpGate({ originUrl: cfg.workerOrigin, adminToken });
      } catch (err) {
        recordCheck('service-ready', false, t0);
        throw new SbaExecutionAbort(recovery ? 'unknown' : 'deployed-unverified', 'ORCH_POSTCHECK_FAILED', err.failedStep ?? 'verify-service', err.providerStatus);
      }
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
      if (!Array.isArray(ctx?.resources) || ctx.resources.length === 0) {
        throw new SbaExecutionAbort('failed', 'ORCH_DESTROY_CONTEXT_INVALID', 'validate-destroy');
      }
      t0 = Date.now();
      // Remove ingress/domain & Worker first, then R2 storage
      const ordered = [...ctx.resources].sort((a, b) => {
        const order = { domain: 0, worker: 1, r2: 2, kv: 3, d1: 4 };
        return (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
      });
      const statusByKey = new Map();
      for (const row of ordered) {
        const st = await driver.deletePreviewResource({ row, cfToken });
        statusByKey.set(row.key, st);
      }
      const lifecycleResources = ctx.resources.map(r => ({
        key: r.key,
        status: statusByKey.get(r.key) ?? 'unknown',
      }));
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
