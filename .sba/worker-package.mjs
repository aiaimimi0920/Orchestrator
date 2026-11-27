import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const workerBuildVersion = '0.7.5';

// Build scripts and dependency installers do not need application or provider secrets.
export function toolEnvironment(source) {
  const permitted = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|TMP|TEMP|TMPDIR|LANG|LC_ALL|CARGO_HOME|RUSTUP_HOME|CARGO_BUILD_JOBS)$/i;
  return { ...Object.fromEntries(Object.entries(source).filter(([k]) => permitted.test(k))),
    CI: 'true', WRANGLER_SEND_METRICS: 'false', CARGO_TERM_COLOR: 'never' };
}

export function workerConfig(repoRoot, { accountId, workerName, snapshotsBucket, hubDefaultId }) {
  const config = JSON.parse(readFileSync(join(repoRoot, 'wrangler.jsonc'), 'utf8'));
  delete config.$schema;
  delete config.build; // Already built, validated and locked before Wrangler starts.
  return { ...config, name: workerName, account_id: accountId, workers_dev: true,
    main: join(repoRoot, config.main),
    vars: { ...config.vars, ORCH_DEFAULT_HUB_ID: hubDefaultId },
    assets: { ...config.assets, directory: join(repoRoot, config.assets.directory) },
    r2_buckets: [{ binding: 'SNAPSHOT_BUCKET', bucket_name: snapshotsBucket }] };
}

export function buildWorker(repoRoot, env) {
  const options = { env, cwd: repoRoot, stdio: 'ignore', timeout: 900_000 };
  const tools = join(repoRoot, 'target', 'sba-tools');
  const binary = join(tools, 'bin', process.platform === 'win32' ? 'worker-build.exe' : 'worker-build');
  execFileSync('rustup', ['target', 'add', 'wasm32-unknown-unknown'], options);
  if (!existsSync(binary) ||
      execFileSync(binary, ['--version'], { ...options, stdio: 'pipe', encoding: 'utf8' }).trim() !== workerBuildVersion) {
    execFileSync('cargo', ['install', '--locked', '--version', `=${workerBuildVersion}`, '--bin', 'worker-build',
      '--root', tools, '--target-dir', join(repoRoot, 'target'), 'worker-build'], options);
  }
  execFileSync(binary, ['--release', '--no-opt', '--', '--locked'],
    { ...options, cwd: join(repoRoot, 'apps', 'orch-cf-worker') });
}

export function prepareWrangler(repoRoot, env) {
  // The managed SBA runtime is Ubuntu, not the developer's Windows host.
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: join(repoRoot, '.sba'), env, stdio: 'ignore', timeout: 180_000 });
  return join(repoRoot, '.sba', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
}
