import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { sha } from './wire.mjs';
import { client, dispatch } from './hub.js';
import { choose, learn, telemetry } from './plan.js';
import { gce } from './gce.js';

const allTypes = [
  'standard',
  'special',
  'optimization',
  'interactive',
  'online',
  'simulation',
  'benchmark',
  'multi',
];
const idFor = (node) =>
  sha('orch.unit.v1:' + node).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-5$3-8$4-$5');
const infra = {
  status: 'infra',
  score: 0,
  ms: 0,
  memory: 0,
  cpu: 0,
  p95: 0,
  p99: 0,
  diagnostic: 'Orch execution unavailable',
};

export function projectUnits(policies, hosts, history, running, now) {
  const units = [];
  for (const policy of policies) {
    const { node, workspace, profiles, dependencies = {}, location, name, memoryMB, calibrations } = policy;
    const host = hosts.find((n) => n.node_id === node);
    const managed = node.startsWith('orch-loom-')
      ? host?.tags.includes('loom-managed-v1')
      : node.startsWith('orch-cloud-');
    const h = history.get(node) ?? {};
    const offline = !host?.online || now - host.last_heartbeat_ms > 60000;
    if (offline && history.has(node)) {
      h.missing = true;
      h.warm = [];
    }
    if (
      !host?.workspaces.some((w) => w.project_id === workspace && (managed || w.is_primary_worktree)) ||
      !host.metrics.max_concurrency ||
      (offline && !(location === 'cloud' && node.startsWith('orch-cloud-')))
    )
      continue;
    const metrics = host.metrics;
    if (!offline && h.missing) {
      h.missing = false;
      h.recoverUntil = now + 300000;
    }
    history.set(node, h);
    const { hints, slow } = telemetry(metrics, h, now);
    h.slow = slow;
    const environment = sha(JSON.stringify([profiles, dependencies]));
    units.push({
      id: idFor(node),
      name,
      location,
      heartbeat: host.last_heartbeat_ms,
      types: policy.types ?? allTypes,
      languages: policy.languages ?? ['python', 'cpp', 'rust'],
      memoryMB,
      calibrations,
      status: policy.paused
        ? 'paused'
        : offline
          ? 'offline'
          : running.has(node) || metrics.active_tasks >= metrics.max_concurrency
            ? 'busy'
            : 'idle',
      inventory: { environment, profiles: Object.keys(profiles), dependencies, segmented: true, ...hints },
    });
  }
  return units;
}

// Coalesce simultaneous completions. Remember a completion arriving during
// sync; do not attach a fresh promise handler to a long-running job per poll.
export function wakeable() {
  let ready = false,
    wake;
  return {
    notify() {
      if (wake) wake();
      else ready = true;
    },
    idle(ms) {
      if (ready) {
        ready = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const timer = setTimeout(finish, ms);
        function finish() {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        }
        wake = finish;
      });
    },
  };
}

export function controller(
  config,
  hub,
  exchange,
  observe = () => {},
  running = new Map(),
  cloud = new Map(),
  activity = wakeable(),
) {
  const { policies } = config;
  if (
    !policies.length ||
    new Set(policies.map((p) => p.node)).size !== policies.length ||
    new Set(policies.map((p) => p.key)).size !== policies.length
  )
    throw Error('duplicate or missing policy');
  for (const p of policies) {
    if (
      !/^[a-f0-9]{64}$/.test(p.key) ||
      !p.node ||
      !p.workspace ||
      !p.nodeBinary ||
      !Object.keys(p.profiles).length ||
      Object.values(p.profiles).some((v) => !/^sha256:[a-f0-9]{64}$/.test(v)) ||
      !['local', 'cloud'].includes(p.location)
    )
      throw Error('invalid policy');
  }
  const history = new Map(),
    owner = Symbol(),
    power = new Map();
  let published = 0,
    signature = '';
  async function run(policy, h, plan, input, signal) {
    const { job, index, token } = plan.begin,
      point = { job, index, token };
    let renewal = Date.now() + (input.leaseSeconds === 45 ? 10000 : 25000);
    const alive = async () => {
      if (Date.now() < renewal) return;
      await exchange({ op: 'renew', ...point });
      renewal = Date.now() + (input.leaseSeconds === 45 ? 10000 : 25000);
    };
    let result;
    const started = Date.now();
    try {
      result = await dispatch(
        hub,
        policy,
        input,
        (data) => exchange({ op: 'progress', ...data, ...point }),
        alive,
        signal,
      );
    } catch (e) {
      if (e.cancelled) {
        await exchange({ op: 'cancel', ...point });
        return;
      }
      h.recoverUntil = Date.now() + 300000;
      observe({ error: e.status ?? e.message, job, index });
      result = { report: infra };
    }
    const { task, report, hit, checked, samples } = result;
    await exchange({ op: 'complete', ...point, task, report });
    if (samples) learn(h, result, job, Date.now());
    observe({
      job,
      index,
      task,
      status: report.status,
      hit,
      checked,
      samples,
      elapsedMs: Date.now() - started,
      submitMs: result.submitMs,
      eventMs: result.eventMs,
      blocks: result.blocks,
    });
  }
  async function tick() {
    const now = Date.now(),
      hosts = await hub('/v1/nodes');
    const units = projectUnits(policies, hosts, history, running, now);
    const current = JSON.stringify(units);
    const publish = current !== signature || now - published > 10000;
    let snapshot = await exchange({ op: 'sync', nodes: publish ? units : undefined });
    if (publish) {
      signature = current;
      published = now;
    }
    for (const [node, active] of running) {
      if (active.owner !== owner) continue;
      const { job, index, token } = active;
      if (
        !snapshot.jobs.some((j) => j.id === job && j.leases[index]?.token === token) ||
        !units.some((n) => n.id === idFor(node))
      )
        active.stop.abort();
    }
    const roster = units.map((n) => ({
      ...n,
      seen: snapshot.now - Math.max(0, now - n.heartbeat),
      environment: n.inventory.environment,
    }));
    for (const [node, driver] of cloud) {
      const n = roster.find((n) => n.id === idFor(node));
      if (driver.guard.node !== node || (n && n.location !== 'cloud')) throw Error('cloud owner mismatch');
      if (power.has(node)) {
        if (n) n.status = 'paused';
        continue;
      }
      const need =
        !!n &&
        n.status !== 'paused' &&
        snapshot.jobs.some(
          (j) =>
            j.allowed.includes(n.id) &&
            ['cloud', 'preferCloud'].includes(j.requirements.policy) &&
            Object.keys(j.parts).length +
              Object.values(j.leases).filter((l) => l.until > snapshot.now).length <
              j.total,
        );
      const busy =
        running.has(node) ||
        n?.status === 'busy' ||
        snapshot.jobs.some((j) =>
          Object.values(j.leases).some((l) => l.unitId === idFor(node) && l.until > snapshot.now),
        );
      const decision = driver.guard.reconcile(
        { ...driver.policy, paused: driver.policy.paused || n?.status === 'paused' },
        need,
        busy,
      );
      if (n && decision.phase !== 'running') n.status = 'paused';
      if (decision instanceof Promise) {
        power.set(
          node,
          decision
            .catch(() => observe({ error: 'cloud reconciliation required', node }))
            .finally(() => power.delete(node)),
        );
      }
    }
    for (const n of roster) {
      const p = policies.find((p) => idFor(p.node) === n.id),
        h = history.get(p.node);
      if (running.has(p.node) || n.status !== 'idle') continue;
      for (const peer of roster) {
        for (const job of snapshot.jobs) {
          const match = Object.entries(job.leases).find(
            ([, l]) => l.unitId === peer.id && l.until > snapshot.now,
          );
          if (match) {
            peer.status = 'busy';
            peer.lease = { job: job.id, index: Number(match[0]), duration: match[1].leaseSeconds };
            break;
          }
        }
      }
      const plan = await choose(snapshot, n, roster, h);
      if (!plan || plan.defer) continue;
      const input = await exchange(plan.begin);
      if (!input.exhausted) {
        input.pythonChecked = plan.pythonChecked;
        input.image = p.profiles[input.problem.profile];
        input.environment = n.environment;
        const stop = new AbortController();
        const promise = run(p, h, plan, input, stop.signal)
          .catch((e) => observe({ error: e.status ?? e.message }))
          .finally(() => {
            running.delete(p.node);
            activity.notify();
          });
        running.set(p.node, { ...plan.begin, promise, stop, owner });
        n.status = 'busy';
      }
      if (n !== roster.at(-1)) snapshot = await exchange({ op: 'sync' });
    }
    return { pending: snapshot.jobs.length, running: running.size };
  }
  return {
    tick,
    idle: activity.idle,
    drain: () =>
      Promise.all([
        ...power.values(),
        ...[...running.values()].filter((a) => a.owner === owner).map((a) => a.promise),
      ]),
  };
}

export function connect(config, observe, running, cloud, activity) {
  const hub = client(
      config.hub,
      config.hubTokenFile ? readFileSync(config.hubTokenFile, 'utf8').trim() : config.hubToken,
    ),
    forge = client(config.forge, config.binding, { 'X-Orch-Project': config.project });
  return controller(config, hub, (input) => forge('/api/orch', input), observe, running, cloud, activity);
}
export function pool(configs, observe) {
  if (
    !configs.length ||
    new Set(configs.map((c) => c.hub)).size !== 1 ||
    new Set(configs.map((c) => c.project)).size !== configs.length
  )
    throw Error('invalid project pool');
  if (
    configs.some((c) => c.gce) &&
    (configs.length !== 1 ||
      !configs[0].policies.some((p) => p.node === configs[0].gce.node && p.location === 'cloud'))
  )
    throw Error('cloud owner mismatch');
  const running = new Map(),
    activity = wakeable(),
    clients = configs.map((c) => connect(c, observe, running, c.gce ? gce(c.gce) : undefined, activity));
  return {
    idle: activity.idle,
    async tick() {
      let pending = 0,
        failed;
      for (const c of [...clients]) {
        const before = running.size;
        try {
          pending += (await c.tick()).pending;
        } catch (e) {
          failed = e;
        }
        if (running.size > before) clients.push(...clients.splice(clients.indexOf(c), 1));
      }
      if (failed) throw failed;
      return { pending, running: running.size };
    },
    drain: () => Promise.all(clients.map((c) => c.drain())),
  };
}
if (import.meta.main) {
  const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const c = pool(Array.isArray(cfg) ? cfg : [cfg], (e) =>
    console.log(JSON.stringify(e.error ? { event: 'compute_fault', status: Number(e.error) || 0 } : e)),
  );
  let stopped = false;
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      stopped = true;
    });
  while (!stopped) {
    try {
      const { pending } = await c.tick();
      await c.idle(pending ? 350 : 2500);
    } catch (e) {
      console.error('compute sync failed', e.status ?? 'transport');
      await wait(2500);
    }
  }
  await c.drain();
}
