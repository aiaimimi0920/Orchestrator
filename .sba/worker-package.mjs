import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stageCloudAssets } from './cloud-assets.mjs';

const workerBuildVersion = '0.7.5';
const baseConfigCache = new Map();

// Build scripts and dependency installers do not need application or provider secrets.
export function toolEnvironment(source) {
  const permitted = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|TMP|TEMP|TMPDIR|LANG|LC_ALL|CARGO_HOME|RUSTUP_HOME|CARGO_BUILD_JOBS)$/i;
  return { ...Object.fromEntries(Object.entries(source).filter(([k]) => permitted.test(k))),
    CI: 'true', WRANGLER_SEND_METRICS: 'false', CARGO_TERM_COLOR: 'never' };
}

// One commitment per source/version and target. Do not include secrets, task
// IDs or timestamps: a later independent verify must reproduce the same value.
export function releaseIdFor({applicationId,applicationVersion,sourceSha,configuration}, repoRoot = null) {
  const defaultClientId = repoRoot ? loadBaseWorkerConfig(repoRoot).vars?.NACCOUNT_CLIENT_ID : 'orchestrator-hub-spa';
  const {workerOrigin,snapshotsBucket}=configuration;
  const naccountClientId = configuration.naccountClientId ?? defaultClientId;
  const identity=['orch.sba.release.v1',applicationId,applicationVersion,sourceSha,
    workerOrigin,naccountClientId,snapshotsBucket];
  if(!identity.every(v=>typeof v==='string' && v.length>0) || !/^[a-f0-9]{40}$/.test(sourceSha))
    throw Error('invalid release identity');
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// SpringBok verifies the origin, checkout and request permit. Do not silently
// treat a standalone invocation or a changed checkout as that frozen source.
export function trustedSource(repoRoot,env,request,run=execFileSync) {
  if(env.SBA_EXECUTE!=='1') return false;
  const gitEnv={...toolEnvironment(env),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'};
  const gitRaw=(...args)=>run('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{
    cwd:repoRoot,env:gitEnv,stdio:['ignore','pipe','ignore'],encoding:'utf8',timeout:15000,windowsHide:true
  });
  const gitLine=(...args)=>gitRaw(...args).trim();
  try {
    const root=realpathSync(repoRoot), metadata=join(root,'.git');
    if(realpathSync(gitLine('rev-parse','--show-toplevel'))!==root ||
       !lstatSync(metadata).isDirectory() || realpathSync(metadata)!==metadata ||
       gitLine('rev-parse','HEAD')!==request.sourceSha ||
       !['https://github.com/'+request.repository,'https://github.com/'+request.repository+'.git'].includes(gitLine('remote','get-url','origin')) ||
       gitRaw('status','--porcelain=v1','--untracked-files=all','--ignored=matching','--ignore-submodules=none','--','.')!=='') return false;
    const entries=gitRaw('ls-files','-v','-z').split('\0').filter(Boolean);
    return entries.length>0 && entries.every(entry=>entry.startsWith('H '));
  } catch {return false;}
}

function loadBaseWorkerConfig(repoRoot) {
  const configPath = join(repoRoot, 'wrangler.jsonc');
  const st = statSync(configPath);
  const cached = baseConfigCache.get(configPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return structuredClone(cached.parsed);
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  delete parsed.$schema;
  delete parsed.build; // Already built, validated and locked before Wrangler starts.
  baseConfigCache.set(configPath, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return structuredClone(parsed);
}

export function workerConfig(repoRoot, { accountId, workerName, workerOrigin, snapshotsBucket, naccountClientId }, releaseId) {
  const config = loadBaseWorkerConfig(repoRoot);
  if(releaseId!==undefined) {
    if(typeof releaseId!=='string'||!/^[a-f0-9]{64}$/.test(releaseId)) throw Error('invalid release identifier');
    // Wrangler substitutes this literal while bundling. It is not an env var
    // that could be changed independently of the deployed program.
    config.define={...config.define,__ORCH_RELEASE_ID__:JSON.stringify(releaseId)};
  }
  let customHost = null;
  if (typeof workerOrigin === 'string' && workerOrigin === config.vars.ORCH_APP_ORIGIN) {
    const host = new URL(workerOrigin).hostname;
    if (!host.endsWith('.workers.dev')) customHost = host;
  }
  return { ...config, name: workerName, account_id: accountId, workers_dev: true,
    ...(customHost ? { routes: [{ pattern: customHost, custom_domain: true }] } : {}),
    main: join(repoRoot, config.main),
    vars: { ...config.vars, NACCOUNT_CLIENT_ID: naccountClientId ?? config.vars.NACCOUNT_CLIENT_ID },
    assets: { ...config.assets, directory: join(repoRoot, config.assets.directory) },
    r2_buckets: [{ binding: 'SNAPSHOT_BUCKET', bucket_name: snapshotsBucket }] };
}

export function buildWorker(repoRoot, env, deployment) {
  const options = { env, cwd: repoRoot, stdio: 'ignore', timeout: 900_000 };
  const tools = join(repoRoot, 'target', 'sba-tools');
  const binary = join(tools, 'bin', process.platform === 'win32' ? 'worker-build.exe' : 'worker-build');
  let targetInstalled = false;
  try {
    targetInstalled = execFileSync('rustup', ['target', 'list', '--installed'],
      { ...options, stdio: 'pipe', encoding: 'utf8' }).split(/\s+/).includes('wasm32-unknown-unknown');
  } catch {
    targetInstalled = false;
  }
  if (!targetInstalled) {
    execFileSync('rustup', ['target', 'add', 'wasm32-unknown-unknown'], options);
  }
  if (!existsSync(binary) ||
      execFileSync(binary, ['--version'], { ...options, stdio: 'pipe', encoding: 'utf8' }).trim() !== workerBuildVersion) {
    execFileSync('cargo', ['install', '--locked', '--version', `=${workerBuildVersion}`, '--bin', 'worker-build',
      '--root', tools, '--target-dir', join(repoRoot, 'target'), 'worker-build'], options);
  }
  execFileSync(binary, ['--release', '--no-opt', '--', '--locked'],
    { ...options, cwd: join(repoRoot, 'apps', 'orch-cf-worker') });
  if(deployment) {
    execFileSync('cargo',['build','--locked','--release','--target','x86_64-unknown-linux-gnu','-p','orch-node'],options);
    stageCloudAssets(deployment.config,repoRoot,deployment.dir,join(repoRoot,'target/x86_64-unknown-linux-gnu/release/orch-node'));
  }
}

export function prepareWrangler(repoRoot, env) {
  // The managed SBA runtime is Ubuntu, not the developer's Windows host.
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: join(repoRoot, '.sba'), env, stdio: 'ignore', timeout: 180_000 });
  return join(repoRoot, '.sba', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
}
