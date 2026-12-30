import { readFileSync, realpathSync } from 'node:fs';
import { sha } from './wire.mjs';
import { client, dispatch } from './hub.js';
import { applicationClient, artifacts } from './managed.mjs';
import { projectUnits, pool } from './controller.js';
import { personalNode } from './personal.mjs';

const samples = {
  python: { 'main.py': 'print(6*7)' },
  cpp: { 'main.cpp': '#include <cstdio>\nint main(){std::puts("42");}' },
  rust: { 'main.rs': 'fn main(){println!("42");}' },
};

// Each check goes through the installed adapter, not the controller's Docker.
// Deliberately not a Forge submission: no artificial scores, no ranking changes.
export async function warmup(hub, project, policies, observe = () => {}) {
  const cache = artifacts(),
    version = crypto.randomUUID();
  for (const p of policies) {
    if (p.paused) continue;
    if (p.approveEvaluator !== true || !p.profiles.standard || p.location !== 'local')
      throw Error('unattended local evaluation not enabled');
    for (const language of p.languages ?? Object.keys(samples)) {
      const files = samples[language];
      if (!Object.hasOwn(samples, language)) throw Error('unknown runtime');
      const source = { language, files };
      const input = {
        scope: project,
        job: crypto.randomUUID(),
        owner: 'orch-preflight',
        version,
        stage: 'dev',
        leaseSeconds: 45,
        source,
        sourceHash: sha(JSON.stringify(source)),
        image: p.profiles.standard,
        environment: sha(JSON.stringify([p.profiles, p.dependencies ?? {}])),
        problem: {
          type: 'standard',
          profile: 'standard',
          timeMs: 3000,
          dependencies: p.dependencies?.standard ?? [],
        },
        test: { input: '', expected: '42' },
      };
      for (let index = 0; index < 2; index++) {
        const task = { ...input, index },
          save = cache.prepare(p, task);
        const r = await dispatch(
          hub,
          p,
          task,
          () => {
            throw Error('unexpected checkpoint');
          },
          () => {},
          AbortSignal.timeout(150000),
        );
        if (r.report.status !== 'ok' || r.report.score !== 1 || (index && !r.hit))
          throw Error(`runtime or cache check failed: ${language} #${index + 1} (${r.report.status}, hit=${!!r.hit})`);
        save?.(r);
        observe({ node: p.node, language, task: r.task, hit: r.hit, peer: !!r.peer });
      }
    }
  }
}
export async function preflight(config, observe) {
  if (
    !config.application ||
    !config.hubTokenFile ||
    config.hubToken ||
    config.leader ||
    config.gce ||
    !/^[a-f0-9]{64}$/.test(config.binding) ||
    !config.policies.some((p) => !p.paused)
  )
    throw Error('expected private application configuration');
  if (process.platform === 'win32' && !/^C:[\\/]/i.test(realpathSync(config.hubTokenFile)))
    throw Error('credential must be local');
  const hub = applicationClient(config),
    forge = client(config.forge, config.binding, { 'X-Orch-Project': config.project });
  const probe = await forge('/api/orch', { op: 'probe' });
  if (!probe.enabled || probe.project !== config.project) throw Error('Forge binding mismatch');
  const nodes = projectUnits(config.policies, await hub('/v1/nodes'), new Map(), new Map(), Date.now());
  if (nodes.length !== config.policies.length || nodes.some((n) => !['paused', 'idle'].includes(n.status)))
    throw Error('expected online, available evaluators');
  await warmup(hub, config.project, config.policies, observe);
}
if (import.meta.main) {
  try {
    const data = JSON.parse(readFileSync(process.argv[2], 'utf8')),
      configs = Array.isArray(data) ? data : [data];
    if (configs.some((c) => c.gce)) throw Error('paid nodes are not allowed');
    pool(configs);
    for (const config of configs) {
      const owner = await personalNode(config);
      try { await preflight(config, (row) => console.log(JSON.stringify(row))); }
      finally { await owner?.stop(); }
    }
    console.log('PASS binding, application, inventory, sandbox, toolchain and cache');
  } catch (e) {
    console.error(
      'Preflight failed',
      e.status ?? e.code ?? (e.constructor === Error ? e.message : 'configuration'),
    );
    process.exitCode = 1;
  }
}
