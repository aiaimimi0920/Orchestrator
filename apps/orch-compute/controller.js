import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { sha } from './wire.mjs';
import { client, dispatch } from './hub.js';
import { choose, learn, telemetry } from './plan.js';
import { gce } from './gce.js';
import { applicationClient, artifacts, sharedArtifact, watchApplication } from './managed.mjs';
import { historyStore } from './history.mjs';
import { personalNode } from './personal.mjs';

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
const activeOn = (running, node) =>
  [...running].filter(([id, r]) => (r.host ?? id) === node).map(([, r]) => r);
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
    const active = activeOn(running, node);
    const slots = Math.min(
      policy.slots ?? 1,
      metrics.max_concurrency,
      hints.pressure || (managed && !host.tags.some((s) => s.startsWith('loom-eval-v1:')))
        ? 1
        : Math.max(1, Math.floor((metrics.free_mem_mib - 1024) / (Math.max(1024, memoryMB) + 256))),
    );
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
      slots,
      hourlyMicros: policy.hourlyMicros,
      calibrations,
      status: policy.paused
        ? 'paused'
        : offline
          ? 'offline'
          : active.some((r) => r.exclusive) || Math.max(active.length, metrics.active_tasks) >= slots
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
      !Number.isInteger(p.memoryMB) ||
      p.memoryMB < 1 ||
      p.memoryMB > 4096 ||
      (p.trustGroup !== undefined &&
        (typeof p.trustGroup !== 'string' || !/^[\w.-]{1,64}$/.test(p.trustGroup))) ||
      (p.hourlyMicros !== undefined &&
        (!Number.isSafeInteger(p.hourlyMicros) || p.hourlyMicros < 0 || p.hourlyMicros > 1e10)) ||
      !Number.isInteger(p.slots ?? 1) ||
      (p.slots ?? 1) < 1 ||
      p.slots > 16 ||
      !Object.keys(p.profiles).length ||
      Object.values(p.profiles).some((v) => !/^sha256:[a-f0-9]{64}$/.test(v)) ||
      !['local', 'cloud'].includes(p.location)
    )
      throw Error('invalid policy');
  }
  const cache = artifacts();
  const store =
    config.application &&
    config.hubTokenFile &&
    historyStore(config.hubTokenFile + '.timing.sqlite', config.project);
  const history = new Map(),
    owner = Symbol(),
    power = new Map();
  if (store) for (const p of policies) history.set(p.node, store.load(p));
  let published = 0,
    signature = '';
  let previous;
  const leader = config.leader ?? crypto.randomUUID();
  const send = exchange;
  exchange = async (body) => {
    try {
      return await send({ ...body, leader });
    } catch (e) {
      if (e.status === 409 && ['renew', 'progress'].includes(body.op)) e.fenced = true;
      throw e;
    }
  };
  async function run(policy, h, plan, input, signal) {
    const { job, index, token } = plan.begin,
      point = { job, index, token };
    let renewal = plan.resume ? 0 : Date.now() + (input.leaseSeconds === 45 ? 10000 : 25000);
    const alive = async () => {
      if (Date.now() < renewal) return;
      await exchange({ op: 'renew', ...point });
      renewal = Date.now() + (input.leaseSeconds === 45 ? 10000 : 25000);
    };
    let result;
    const started = Date.now();
    let share;
    try {
      if (!plan.resume) share = await sharedArtifact(cache, hub, config.binding, policy, input, observe);
      result = await dispatch(
        hub,
        policy,
        input,
        (data) => exchange({ op: 'progress', ...data, ...point }),
        alive,
        signal,
        async (task, dispatch) => exchange({ op: 'attach', ...point, task, dispatch }),
        plan.resume,
      );
    } catch (e) {
      if (e.fenced) return;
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
    if (share && report.status === 'ok') await share(result);
    if (samples) learn(h, result, job, Date.now());
    if (store) store.save(policy, h);
    observe({
      job,
      index,
      task,
      status: report.status,
      hit,
      checked,
      peer: result.peer,
      samples,
      elapsedMs: Date.now() - started,
      submitMs: result.submitMs,
      eventMs: result.eventMs,
      blocks: result.blocks,
    });
  }
  function launch(p, h, plan, input, exclusive) {
    const stop = new AbortController(),
      id = plan.begin.token;
    const promise = run(p, h, plan, input, stop.signal)
      .catch((e) => observe({ error: e.status ?? e.message }))
      .finally(() => {
        running.delete(id);
        activity.notify();
      });
    running.set(id, { ...plan.begin, host: p.node, exclusive, promise, stop, owner });
  }
  async function tick() {
    const now = Date.now(),
      hosts = await hub('/v1/nodes');
    const units = projectUnits(policies, hosts, history, running, now);
    const current = JSON.stringify(units);
    const publish = current !== signature || now - published >= 8000;
    const update = await exchange({
      op: 'sync',
      nodes: publish ? units : undefined,
      wake: publish ? hub.wake : undefined,
      cursor: previous?.cursor,
    });
    if (!update.unchanged) previous = update;
    const snapshot = { now: update.now, jobs: structuredClone(previous.jobs) };
    if (publish) {
      signature = current;
      published = now;
    }
    for (const active of running.values()) {
      if (active.owner !== owner) continue;
      const { job, index, token } = active;
      if (
        !snapshot.jobs.some((j) => j.id === job && j.leases[index]?.token === token) ||
        !units.some((n) => n.id === idFor(active.host))
      )
        active.stop.abort();
    }
    const roster = units.map((n) => ({
      ...n,
      seen: snapshot.now - Math.max(0, now - n.heartbeat),
      environment: n.inventory.environment,
      active: hosts.find((host) => idFor(host.node_id) === n.id)?.metrics.active_tasks,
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
        activeOn(running, node).length > 0 ||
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
    const exclusive = (j) => [j.requirements.policy, j.requirements.type].includes('benchmark');
    for (const j of snapshot.jobs)
      for (const [index, lease] of Object.entries(j.leases)) {
        if (lease.until <= snapshot.now) continue;
        const n = roster.find((n) => n.id === lease.unitId);
        if (!n) continue;
        n.lease = { job: j.id, index: Number(index), duration: lease.leaseSeconds };
        n.used = (n.used ?? 0) + 1;
        if (n.used >= n.slots || exclusive(j)) n.status = 'busy';
        if (!lease.task || running.has(lease.token) || lease.environment !== n.environment) continue;
        const p = policies.find((p) => idFor(p.node) === n.id);
        launch(
          p,
          history.get(p.node),
          { begin: { job: j.id, index: Number(index), token: lease.token }, resume: lease },
          { problem: { steps: j.requirements.steps }, leaseSeconds: lease.leaseSeconds },
          exclusive(j),
        );
      }
    // Round robin: fill a first slot everywhere before adding parallelism.
    rounds: for (let slot = 0; slot < Math.max(0, ...roster.map((n) => n.slots)); slot++)
      for (const n of roster) {
        const p = policies.find((p) => idFor(p.node) === n.id),
          h = history.get(p.node);
        const active = activeOn(running, p.node);
        n.active = Math.max(n.active ?? 0, active.length);
        if (n.active >= n.slots || n.status !== 'idle' || active.some((a) => a.exclusive)) continue;
        const plan = await choose(snapshot, n, roster, h);
        if (!plan || plan.defer) continue;
        let input;
        try {
          input = await exchange(plan.begin);
        } catch (e) {
          if (e.status !== 409) throw e;
          previous = undefined;
          activity.notify();
          break rounds;
        }
        if (!input.exhausted) {
          const { claim } = input;
          delete input.claim;
          const j = snapshot.jobs.find((j) => j.id === plan.begin.job);
          input.pythonChecked = plan.pythonChecked;
          input.image = p.profiles[input.problem.profile];
          input.environment = n.environment;
          launch(p, h, plan, input, exclusive(j));
          if (!claim) break rounds;
          j.rev = claim.rev;
          j.leases[plan.begin.index] = claim.lease;
          j.state = 'running';
          j.lastClaimedAt = claim.lease.started;
          delete j.queueTurn;
          j.attempts[plan.begin.index] = (j.attempts[plan.begin.index] ?? 0) + 1;
          const carry = snapshot.jobs.find((j) => j.id === plan.begin.carry);
          if (carry) {
            carry.rev = claim.carryRev;
            carry.queueTurn = j.lastClaimedAt;
          }
          n.used = (n.used ?? 0) + 1;
          for (const { index, test, lease } of claim.batch ?? []) {
            const begin = { job: j.id, index, token: lease.token };
            launch(
              p,
              h,
              { begin },
              { ...input, index, test, resume: undefined, pythonChecked: undefined },
              false,
            );
            j.leases[index] = lease;
            j.attempts[index] = 1;
            n.used++;
          }
          if (n.used >= n.slots || exclusive(j)) n.status = 'busy';
          n.lease = { job: j.id, index: plan.begin.index, duration: input.leaseSeconds };
        } else break rounds;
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

export function connect(config, observe = () => {}, running, cloud, activity = wakeable()) {
  const hub = applicationClient(config),
    forge = client(config.forge, config.binding, { 'X-Orch-Project': config.project });
  const controllerClient = controller(
    { ...config, leader: crypto.randomUUID() },
    hub,
    (input) => forge('/api/orch', input),
    observe,
    running,
    cloud,
    activity,
  );
  controllerClient.watch = (signal) => watchApplication(hub, activity, observe, signal);
  return controllerClient;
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
    watch: (signal) => Promise.all(clients.map((c) => c.watch(signal))),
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
  if (Array.isArray(cfg) && cfg.some((c) => c.personal)) throw Error('expected one personal configuration');
  const c = pool(Array.isArray(cfg) ? cfg : [cfg], (e) =>
    console.log(JSON.stringify(e.error ? { event: 'compute_fault', status: Number(e.error) || 0 } : e)),
  );
  let stopped = false;
  const owner = await personalNode(cfg);
  const stop = new AbortController();
  owner?.closed.then(() => {
    if (!stopped) { stopped = true; process.exitCode = 1; stop.abort(); }
  });
  const watching = c.watch(stop.signal);
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      stopped = true;
      stop.abort();
    });
  while (!stopped) {
    try {
      const { pending } = await c.tick();
      // Idle refresh is for the 20s leader lease and missed notifications only.
      await c.idle(pending ? 700 : 8500);
    } catch (e) {
      console.error('compute sync failed', e.status ?? 'transport');
      await wait(2500);
    }
  }
  await c.drain();
  await owner?.stop();
  await watching;
}
