import {
  orderQueue,
  nextVerificationIndex,
  capacityFor,
  constrained,
  spareDemand,
  fasterTailPeer,
  yieldRetry,
  retryContext,
  pythonCheck,
  carryTurn,
  placementHints,
  competingStart,
} from './placement.js';

export function telemetry(metrics, history, now) {
  const raw = (history.samples ?? [])
    .filter((s) => s.at > now - 120000)
    .slice(-3)
    .map((s) => s.ms)
    .join(':');
  const pressure =
    metrics.free_mem_mib < 1536
      ? 'memory'
      : metrics.free_disk_gib < 4
        ? 'io'
        : metrics.cpu_usage_pct >= 85
          ? 'cpu'
          : undefined;
  const hints = placementHints(history.recoverUntil > now, raw, pressure);
  return { hints, slow: competingStart(hints, raw) };
}

export function learn(history, data, job, now) {
  history.samples = [
    ...(history.samples ?? []),
    ...data.samples
      .filter((s) => s.ready || s.startupExpired)
      .map((s) => ({
        at: now - s.requestMs - s.cleanupMs,
        ms: Math.min(8000, s.startupMs),
      })),
  ]
    .sort((a, b) => a.at - b.at)
    .slice(-3);
  history.warm = (history.warm ?? []).filter((w) => w.job !== job);
  if (data.resident && data.report.status === 'ok')
    history.warm = [...history.warm, { job, at: now }].slice(-4);
  if (data.report.status !== 'infra') history.recoverUntil = 0;
}

export async function choose(snapshot, here, nodes, history = {}) {
  const { now } = snapshot,
    jobs = [...snapshot.jobs];
  const eligible = (j, n) => j.allowed.includes(n.id) && n.status !== 'paused' && n.status !== 'offline';
  const roster = () => nodes;
  const hints = here.inventory,
    warm = (history.warm ?? []).filter((w) => w.at > now - 30000).map((w) => w.job);
  const hasCapacity = capacityFor(here, roster, eligible, jobs, now);
  const live = (j, i) => j.leases[i]?.until > now;
  if (
    here.status !== 'idle' ||
    jobs.some((j) => Object.values(j.leases).some((l) => l.until > now && l.unitId === here.id))
  )
    return;
  await orderQueue(jobs, now, here, warm, roster, eligible);
  for (const j of jobs) {
    if (!eligible(j, here)) continue;
    const r = j.requirements;
    const preferred =
      now - j.created < 30000 ? { preferCloud: 'cloud', preferLocal: 'local' }[r.policy] : null;
    if (preferred && preferred !== here.location && (await hasCapacity(j, preferred))) continue;
    let index =
      j.kind === 'verification'
        ? nextVerificationIndex(j, now)
        : Array.from({ length: j.total }, (_, i) => i).find((i) => !j.parts[i] && !live(j, i));
    if (index == null) continue;
    const demand = constrained(hints) && spareDemand(j, index, now);
    const grace = history.slow && !history.defer;
    if (demand) {
      const avoidBuild =
        grace && !!hints.pressure && demand === 1 && j.total === 2 && Object.keys(j.attempts).length === 1;
      if (await hasCapacity(j, 'local', { healthyOnly: true, reserve: demand, avoidBuild })) continue;
    } else if (grace && (await fasterTailPeer(j, index, jobs, now, here, roster, eligible))) {
      history.defer = true;
      return { defer: true };
    }
    if (
      hints.recovering &&
      j.kind === 'job' &&
      !j.attempts[index] &&
      r.timeMs > 45000 &&
      !r.node &&
      r.policy !== 'benchmark' &&
      r.type !== 'benchmark'
    ) {
      const wait = now - j.created < 12000 && (await hasCapacity(j, preferred, { healthyOnly: true }));
      if (wait || !Object.values(j.parts).some((p) => p.unitId === here.id)) {
        const quick = j.quick?.find((i) => i < j.total && !j.attempts[i] && !j.parts[i] && !live(j, i));
        if (quick != null) index = quick;
        else if (wait) continue;
      }
    }
    if (j.leases[index] && (await yieldRetry(j, j.leases[index], now, here, preferred, hasCapacity)))
      continue;
    const next = {
      ...j,
      state: 'running',
      leases: { ...j.leases, [index]: { until: now + 1 } },
      attempts: { ...j.attempts, [index]: (j.attempts[index] ?? 0) + 1 },
    };
    const carry = carryTurn(
      jobs.filter((x) => x !== j),
      next,
      now,
    )[0]?.id;
    history.defer = undefined;
    return {
      begin: {
        op: 'begin',
        job: j.id,
        rev: j.rev,
        index,
        node: here.id,
        token: crypto.randomUUID(),
        carry,
        ...retryContext(j, index, here.id),
      },
      ...pythonCheck(next, index, here.environment),
    };
  }
  history.defer = undefined;
}
