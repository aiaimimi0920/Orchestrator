const parallelism = 3;
export const testingWrong = (v) => !!v.wrong && Object.keys(v.parts).length >= v.tiers.length;
export const runningPoints = (v, now) => Object.values(v.leases).filter((l) => l.until > now).length;

// Never speculate across the reference/probe boundary. A negative control
// stops on its first wrong answer, so only one official point may run at once.
export function nextVerificationIndex(v, now) {
  const probe = testingWrong(v);
  if (runningPoints(v, now) >= (probe ? 1 : parallelism)) return;
  const end = v.stop?.index ?? (probe ? v.total : v.tiers.length);
  for (let i = probe ? v.tiers.length : 0; i < end; i++)
    if (!v.parts[i] && !(v.leases[i]?.until > now)) return i;
}
// Optional short-lease telemetry. Discard malformed hints, never the claim.
export function startupHint(raw) {
  if (typeof raw !== 'string' || raw.length > 14) return;
  const samples = raw.split(':');
  if (samples.length > 3 || samples.some((s) => !/^(0|[1-9]\d{0,3})$/.test(s) || Number(s) > 8000)) return;
  return {
    count: samples.length,
    averageMs: Math.round(samples.reduce((sum, s) => sum + Number(s), 0) / samples.length),
    delayed: samples.filter((s) => Number(s) >= 4000).length >= 2,
  };
}

export function placementHints(linkRecovering, startupHeader, pressureHeader) {
  const startup = startupHint(startupHeader);
  return {
    ...(linkRecovering ? { recovering: true } : {}),
    ...(startup ? { startup } : {}),
    ...(['cpu', 'memory', 'io'].includes(pressureHeader) ? { pressure: pressureHeader } : {}),
  };
}

export function constrained(inventory) {
  return !!(inventory.pressure || inventory.startup?.delayed);
}

function standardPython(j) {
  const r = j.requirements;
  return (
    j.kind === 'job' &&
    j.language === 'python' &&
    ['dev', 'official'].includes(j.stage) &&
    r.type === 'standard' &&
    r.profile === 'standard' &&
    r.steps === 1 &&
    r.policy !== 'benchmark'
  );
}

// Each short point may cost two cold starts. Give faster peers one chance
// to poll, not an entire idle backoff. Never wait on a single spike.
export function competingStart(hints, raw) {
  return !!hints.startup && !hints.recovering && raw.split(':').filter((s) => Number(s) >= 1500).length >= 2;
}

function shortTail(job, now) {
  return (
    standardPython(job) &&
    !job.requirements.node &&
    job.requirements.timeMs <= 3000 &&
    ['local', 'preferLocal', 'any'].includes(job.requirements.policy) &&
    now - job.created < 30000
  );
}

function fastStartup(inventory, limit = 650) {
  const speed = inventory?.startup;
  return speed?.count >= 2 && speed.averageMs > 0 && speed.averageMs <= limit;
}

function pairedTail(job, other, now) {
  return (
    job.total === 1 &&
    other.total === 1 &&
    job.state === 'queued' &&
    other.state === 'queued' &&
    !other.attempts[0] &&
    // For one entrant, both submissions must already have been queued when
    // the preceding lease passed its turn to the head. Never wait for a pair
    // of fresh submissions or treat a later arrival as part of that burst.
    (job.owner !== other.owner || (job.queueTurn >= other.created && job.queueTurn <= now)) &&
    job.scope === other.scope &&
    job.arena === other.arena &&
    job.version === other.version &&
    job.stage === other.stage &&
    shortTail(other, now)
  );
}

// A last point or submission can miss its previous runner by one poll.
// Two typical startups are only a timing hint, not proof of completion.
function finishingPeer(job, jobs, peer, now) {
  const previous = recentShortJob(peer, jobs, now);
  if (!previous) return false;
  const lease = previous.leases[peer.lease.index];
  const elapsed = now - lease.started;
  if (lease.environment !== peer.environment || elapsed < 2 * peer.inventory.startup.averageMs) return false;
  if (previous === job) {
    // One unclaimed point and exactly one in flight. Keep the first wave
    // parallel; only extend the pair rule past clean, same-environment points.
    if (job.state !== 'running' || elapsed >= 2000) return false;
    const done = Object.entries(job.parts);
    return (
      done.length === job.total - 2 &&
      done.every(([i, p]) => p.status === 'ok' && p.environment === peer.environment && job.attempts[i] === 1)
    );
  }
  return (
    job.total === 1 &&
    job.state === 'queued' &&
    !!job.queueTurn &&
    elapsed < 4000 &&
    previous.total === 1 &&
    previous.owner === job.owner &&
    previous.scope === job.scope &&
    previous.arena === job.arena &&
    previous.version === job.version &&
    previous.stage === job.stage &&
    lease.started === job.queueTurn
  );
}

export async function fasterTailPeer(job, index, jobs, now, here, roster, eligible) {
  if (!shortTail(job, now) || job.attempts[index] || !/^[a-f0-9]{64}$/.test(here.environment)) return false;
  const pending = (j) => j.total - Object.keys(j.parts).length - runningPoints(j, now);
  const demand = pending(job);
  if (demand < 1 || demand > 2) return false;
  // Never hold a second point whose previous lease has expired.
  if (demand === 2 && Object.keys(job.attempts).some((i) => !job.parts[i] && !(job.leases[i]?.until > now)))
    return false;
  const other = jobs.find((j) => j !== job && (j.kind !== 'job' || pending(j) > 0));
  // Two independent cold submissions must fit in the same wave, in either
  // polling order. Never look past the head or delay a larger backlog.
  if (other && (other.kind !== 'job' || jobs.length !== 2 || jobs[0] !== job || !pairedTail(job, other, now)))
    return false;
  const slots = other ? 2 : demand;
  const limit = Math.min(650, here.inventory.startup.averageMs / 3);
  const available = new Set();
  for (const peer of await roster(job)) {
    const inv = peer.inventory;
    if (
      peer.id !== here.id &&
      peer.location === 'local' &&
      peer.seen > now - 10000 &&
      peer.environment === here.environment &&
      fastStartup(inv, limit) &&
      !inv.recovering &&
      !constrained(inv) &&
      (peer.status === 'idle' || (slots === 1 && finishingPeer(job, jobs, peer, now))) &&
      eligible(job, peer) &&
      (!other || eligible(other, peer))
    ) {
      available.add(peer.id);
      if (available.size === slots) return true;
    }
  }
  return false;
}

// Carry only the first failed identity through the second lease of this point.
// Expired leases are not infrastructure reports. Never infer a point from job totals.
export function retryContext(job, index, runner) {
  const prior = job.leases[index];
  const r = job.requirements;
  if (
    job.attempts[index] === 1 &&
    prior &&
    !prior.token &&
    prior.unitId !== runner &&
    job.kind === 'job' &&
    ['dev', 'official'].includes(job.stage) &&
    !r.node &&
    r.type !== 'benchmark' &&
    ['local', 'preferLocal', 'any'].includes(r.policy)
  )
    return { firstInfra: prior.unitId };
  return {};
}

export function yieldRetry(job, prior, now, here, preferred, hasCapacity) {
  if (now - prior.until >= 12000) return false;
  const startupFault = prior.startupTimeout && now - prior.until < 2000 && shortTail(job, now) ? prior : null;
  if (prior.unitId === here.id) return hasCapacity(job, preferred, { startupFault });
  // A → B → A can exhaust the budget while C is idle or finishing a short job.
  if (!prior.token && prior.firstInfra === here.id && here.location === 'local')
    return hasCapacity(job, 'local', { healthyOnly: true, exclude: prior.unitId, reserve: 1, startupFault });
  return false;
}

// Never infer eligibility from a busy flag alone (it can refer to another project).
function recentShortJob(node, jobs, now) {
  if (
    node.status !== 'busy' ||
    node.location !== 'local' ||
    node.lease?.duration !== 45 ||
    !fastStartup(node.inventory) ||
    node.inventory.recovering ||
    constrained(node.inventory)
  )
    return;
  const job = jobs.find((j) => j.id === node.lease.job);
  const lease = job?.leases[node.lease.index];
  if (
    lease?.unitId === node.id &&
    lease.until > now &&
    now - lease.started < 10000 &&
    job.attempts[node.lease.index] === 1 &&
    shortTail(job, now)
  )
    return job;
}

// A busy runner can cover its own second point without another Python build.
// Measure from the first lease, not the latest poll. Only a successful result
// can authorize syntax reuse; this check never creates a lease or a proof.
function sameBuild(job, node, here, now) {
  const lease = job.leases[node.lease.index];
  return (
    /^[a-f0-9]{64}$/.test(here.environment) &&
    node.environment === here.environment &&
    lease.environment === here.environment &&
    now >= lease.started &&
    now - lease.started < 2000 &&
    node.inventory.startup.averageMs * 3 <= here.inventory.startup.averageMs
  );
}

export function capacityFor(here, roster, eligible, jobs, now) {
  const deferredTo = new Set(); // One idle peer cannot take the entire backlog in this poll.
  return async (
    job,
    location,
    { healthyOnly = false, reserve = 0, exclude, startupFault, avoidBuild } = {},
  ) => {
    const peers = [];
    const busyJobs = avoidBuild ? [job] : startupFault ? jobs : null;
    for (const n of await roster(job)) {
      if (
        n.id === here.id ||
        n.id === exclude ||
        (location && n.location !== location) ||
        !n.inventory ||
        (healthyOnly && (deferredTo.has(n.id) || n.inventory.recovering || constrained(n.inventory)))
      )
        continue;
      if (n.status !== 'idle') {
        // When B polls, a busy A is not evidence of a fresh third runner.
        if (!busyJobs || n.id === startupFault?.firstInfra || !recentShortJob(n, busyJobs, now)) continue;
        if (avoidBuild && !sameBuild(job, n, here, now)) continue;
      }
      if (!eligible(job, n)) continue;
      if (!reserve) return true;
      peers.push(n.id);
      if (peers.length === reserve) {
        for (const id of peers) deferredTo.add(id);
        return true;
      }
    }
    return false;
  };
}

// A successful point of this immutable submission already checked main.py in
// that environment. Never transfer files, diagnostics, results or node IDs.
export function pythonCheck(j, index, environment) {
  if (
    !standardPython(j) ||
    j.attempts[index] !== 1 ||
    !/^[a-f0-9]{64}$/.test(environment) ||
    !Object.values(j.parts).some((p) => p.status === 'ok' && p.environment === environment)
  )
    return {};
  return { pythonChecked: { job: j.id, sourceHash: j.source, environment } };
}

// Number of spare slots needed to cover this wave without the slow runner.
// Zero means this work is exempt, not that it can be skipped unconditionally.
export function spareDemand(j, index, now) {
  const r = j.requirements;
  if (
    now - j.created >= 12000 ||
    j.attempts[index] ||
    j.kind === 'experiment' ||
    r.node ||
    r.type === 'benchmark' ||
    r.policy === 'benchmark'
  )
    return 0;
  if (j.kind !== 'verification') return j.total - Object.keys(j.parts).length - runningPoints(j, now);
  // Reuse the verifier's concurrency cap, stop index and serial probe boundary.
  const view = { ...j, leases: { ...j.leases } };
  let slots = 0;
  for (let i = index; i !== undefined; i = nextVerificationIndex(view, now)) {
    view.leases[i] = { until: now + 1 };
    slots++;
  }
  return slots;
}

// Once the last point is leased this job may disappear before the next poll.
// Carry its turn to one waiting sibling in the same revision-guarded batch.
// This is not a claim: it must never qualify the sibling for warm placement.
export function carryTurn(jobs, claimed, now) {
  if (claimed.kind !== 'job') return [];
  if (Object.keys(claimed.parts).length + runningPoints(claimed, now) < claimed.total) return [];
  const next = jobs.find(
    (j) => j.kind === 'job' && j.state === 'queued' && j.scope === claimed.scope && j.owner === claimed.owner,
  );
  if (!next || next.queueTurn >= now) return [];
  return [{ ...next, queueTurn: now }];
}

// A slow first point can outlast an entire rotation. Lend one fast slot only
// for the exact turn carried by that lease, never twice while it is in flight.
async function catchUp(jobs, priority, now, here, roster, eligible) {
  if (!fastStartup(here.inventory)) return;
  if (priority.get(jobs[0]).slots !== 0 || !/^[a-f0-9]{64}$/.test(here.environment)) return;
  const next = jobs.find((j) => j.state === 'queued');
  if (
    !next?.queueTurn ||
    next.total !== 1 ||
    priority.get(next).slots !== 1 ||
    now - next.queueTurn < 4000 ||
    !shortTail(next, now) ||
    !eligible(next, here)
  )
    return;
  const prior = jobs.find((j) => j.owner === next.owner && j.state === 'running');
  const lease = prior?.leases[0];
  if (
    lease?.started !== next.queueTurn ||
    lease.until <= now ||
    lease.leaseSeconds !== 45 ||
    lease.environment !== here.environment ||
    prior.attempts[0] !== 1 ||
    prior.arena !== next.arena ||
    prior.version !== next.version
  )
    return;
  for (const j of jobs) {
    if (j.scope !== next.scope || j.stage !== next.stage || !shortTail(j, now)) return;
    if (j.owner === next.owner) {
      if (j.total !== 1 || (j !== prior && (j.state !== 'queued' || j.attempts[0]))) return;
    } else if (
      !(j.lastClaimedAt > next.queueTurn) ||
      Object.entries(j.attempts).some(([i, n]) => n > 1 || (!j.parts[i] && !(j.leases[i]?.until > now)))
    )
      return;
  }
  const peer = (await roster(next)).find((n) => n.id === lease.unitId);
  const slow = peer?.inventory?.startup;
  const limit = Math.max(1500, here.inventory.startup.averageMs * 3);
  if (peer?.status === 'busy' && slow?.count >= 2 && slow.averageMs >= limit) return next;
}

// The query supplies FIFO order. Group pending submissions by project and entrant.
export async function orderQueue(jobs, now, here, warm, roster, eligible) {
  const entrants = new Map();
  const priority = new Map();
  for (const j of jobs) {
    if (j.kind === 'experiment') {
      priority.set(j, { slots: Infinity, turn: Infinity });
      continue;
    }
    const slots = runningPoints(j, now);
    if (j.kind === 'verification') {
      // The first verification slot queues normally. Extra slots come last.
      priority.set(j, { slots: slots ? Infinity : 0, turn: j.created });
      continue;
    }
    const key = `${j.scope}:${j.owner}`;
    if (!entrants.has(key)) entrants.set(key, { slots: 0, turn: j.created });
    const owner = entrants.get(key);
    owner.slots += slots;
    const turn = j.lastClaimedAt ?? j.queueTurn;
    if (turn != null) {
      owner.turn = Math.max(owner.turn, turn);
      owner.served = true;
    }
    priority.set(j, owner);
  }
  jobs.sort((a, b) => {
    const x = priority.get(a),
      y = priority.get(b);
    return x.slots - y.slots || x.turn - y.turn || Number(!!x.served) - Number(!!y.served);
  });
  if (jobs.length < 2 || !here || here.inventory.recovering || constrained(here.inventory)) return;
  const next = await catchUp(jobs, priority, now, here, roster, eligible);
  if (next) {
    jobs.splice(jobs.indexOf(next), 1);
    jobs.unshift(next);
    return;
  }
  if (!warm.length) return;
  const head = jobs[0];
  const index = jobs.slice(0, 3).findIndex((j) => warm.includes(j.id));
  if (index <= 0) return;
  const wave = jobs.slice(0, index + 1);
  const owners = new Set();
  // Only exchange the order of peers in one round. Never skip a new entrant,
  // an unresolved retry, another arena or a submission that is already behind.
  for (const j of wave) {
    if (
      j.kind !== 'job' ||
      j.scope !== head.scope ||
      j.arena !== head.arena ||
      j.version !== head.version ||
      j.stage !== head.stage ||
      j.language !== head.language ||
      j.requirements.node ||
      j.requirements.type === 'benchmark' ||
      !['any', 'local', 'preferLocal'].includes(j.requirements.policy) ||
      owners.has(j.owner) ||
      priority.get(j).slots !== 0 ||
      !j.lastClaimedAt ||
      now - j.lastClaimedAt >= 30000 ||
      Object.keys(j.leases).length ||
      Object.keys(j.parts).length !== Object.keys(head.parts).length ||
      !eligible(j, here)
    )
      return;
    owners.add(j.owner);
  }
  const prior = (j, n) =>
    Object.values(j.parts).some(
      (p) => p.status === 'ok' && p.unitId === n.id && p.environment === n.environment,
    );
  const candidate = wave.pop();
  if (!prior(candidate, here)) return;
  const nodes = await roster(head);
  const used = new Set([here.id]);
  for (const j of wave) {
    const peer = nodes.find(
      (n) =>
        !used.has(n.id) &&
        n.status === 'idle' &&
        n.location === 'local' &&
        n.inventory &&
        !n.inventory.recovering &&
        !constrained(n.inventory) &&
        eligible(j, n) &&
        prior(j, n),
    );
    if (!peer) return;
    used.add(peer.id);
  }
  jobs.splice(index, 1);
  jobs.unshift(candidate);
}
