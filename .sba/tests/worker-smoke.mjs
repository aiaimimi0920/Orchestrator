// Requires the built Worker and `npm ci` in .sba. Only loopback + ephemeral local storage.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';
import { toolEnvironment, workerConfig } from '../worker-package.mjs';
import { createProductionOps } from '../deployer.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'orch-local-smoke-'));
const config = workerConfig(root, { workerName: 'orch-smoke-hub', snapshotsBucket: 'orch-smoke-snapshots', hubDefaultId: 'smoke' });
const file = join(dir, 'wrangler.json');
const token = 'only-for-isolated-workerd-smoke';
let worker;
try {
  writeFileSync(file, JSON.stringify(config));
  execFileSync(process.execPath, [join(root, '.sba/node_modules/wrangler/bin/wrangler.js'),
    'deploy', '--dry-run', '--config', file, '--outdir', join(dir, 'bundle')],
  { cwd: root, env: toolEnvironment(process.env), stdio: 'inherit', timeout: 120_000 });
  worker = await unstable_dev(config.main, {
    config: file, local: true, ip: '127.0.0.1', port: 0, inspectorPort: 0, persist: false,
    vars: { ...config.vars, ORCH_ADMIN_TOKEN: token, ORCH_MASTER_SECRET: 'isolated-master-secret-not-for-production' },
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  const fetch = (path, opts) => worker.fetch(path, { ...opts, signal: AbortSignal.timeout(12_000) });
  const web = await fetch('/');
  assert.equal(web.status, 200);
  assert.match(await web.text(), /<title>Orchestrator/);
  const health = await fetch('/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), '*');
  assert.equal((await health.json()).nodes_total, 0);
  const rpc = { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) };
  assert.equal((await fetch('/mcp', rpc)).status, 401);
  const auth = { authorization: `Bearer ${token}` };
  // Run the exact post-publish health/auth/tools checks, against loopback only.
  await createProductionOps({ repoRoot: root, env: {} }).verifyPublicAndMcpGate({
    originUrl: `http://127.0.0.1:${worker.port}`, adminToken: token });
  const key = '/v1/snapshots/orch-staging/smoke';
  assert.equal((await fetch(key)).status, 401);
  assert.ok((await fetch(key, { method: 'PUT', headers: auth, body: 'local test' })).ok);
  assert.equal(await (await fetch(key, { headers: auth })).text(), 'local test');
  console.log('PASS: bundle, web console, SQLite health + CORS, MCP 401 + tools/list, bound R2 auth + write/read (local only)');
} finally {
  try { await worker?.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
}
