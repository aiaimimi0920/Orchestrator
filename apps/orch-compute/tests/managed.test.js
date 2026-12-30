import test from 'node:test';
import assert from 'node:assert/strict';
import { artifacts, applicationClient } from '../managed.mjs';
import { buildIdentity } from '../wire.mjs';
import { choose } from '../plan.js';
import { historyStore } from '../history.mjs';

test('startup samples survive only in the matching node and image domain', () => {
  const timing = historyStore(':memory:', 'project'),
    node = { node: 'pc', profiles: { standard: 'img' } };
  try {
    const now = Date.now();
    timing.save(node, {
      samples: [{ ms: 145, at: now, source: 'never persist' }],
      warm: ['not trusted on restart'],
    });
    assert.deepEqual(timing.load(node), { samples: [{ ms: 145, at: now }], recoverUntil: 0 });
    assert.deepEqual(timing.load({ ...node, node: 'other' }), {});
    assert.deepEqual(timing.load({ ...node, profiles: { standard: 'img2' } }), {});
    assert.deepEqual(timing.load(node, now + 310000), {});
  } finally {
    timing.close();
  }
});

test('no artifact or runtime data crosses project, source, owner, version, image or trust group', () => {
  const cache = artifacts(),
    p = { node: 'a', trustGroup: 'pair', location: 'local' },
    peer = { ...p, node: 'b' };
  const t = {
    scope: 'x',
    owner: 'one',
    version: 'v1',
    leaseSeconds: 45,
    stage: 'official',
    image: 'pinned',
    environment: 'env',
    problem: { profile: 'standard', type: 'standard', timeMs: 500 },
    source: { files: { 'main.cpp': 'x' }, language: 'cpp' },
  };
  cache.prepare(p, { ...t })({ artifact: 'YWJj', params: { secret: 'hidden' }, report: { score: 1 } });
  for (const change of [
    { scope: 'y' },
    { owner: 'two' },
    { version: 'v2' },
    { image: 'other' },
    { environment: 'other' },
    { source: { ...t.source, files: { 'main.cpp': 'y' } } },
    { problem: { ...t.problem, policy: 'benchmark' } },
    { problem: { ...t.problem, sdk: { cpp: {} } } },
  ]) {
    const next = { ...t, ...change };
    cache.prepare(peer, next);
    assert.equal(next.artifact, undefined);
  }
  for (const change of [{ trustGroup: 'other' }, { trustGroup: undefined }, { location: 'cloud' }]) {
    const next = { ...t };
    cache.prepare({ ...peer, ...change }, next);
    assert.equal(next.artifact, undefined);
  }
  const next = { ...t, source: { ...t.source, params: { seed: 5 } } };
  cache.prepare(peer, next);
  assert.equal(next.artifact, 'YWJj');
  assert.equal(next.report, undefined);
  assert.equal(next.params, undefined);
  assert.notEqual(buildIdentity(t).key, buildIdentity({ ...t, scope: 'foreign' }).key);
});

test('mismatched application may not publish a directory or claim a point', async (t) => {
  const workspace = 'a'.repeat(64),
    project = crypto.randomUUID(),
    hub = 'https://example.invalid/auth/application';
  const c = {
    project,
    hub,
    hubToken: `orch_application_${workspace}.${project}.${'b'.repeat(43)}`,
    application: { workspace, limit: 1 },
    policies: [{ node: 'a', workspace: 'Judge', nodeBinary: '/usr/bin/node', location: 'local' }],
  };
  for (const change of [
    { project: crypto.randomUUID() },
    { gce: {} },
    { application: undefined },
    { policies: [{ ...c.policies[0], slots: 2 }] },
  ])
    assert.throws(() => applicationClient({ ...c, ...change }));
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    paths.push(url);
    return Response.json({ scope: 'application', workspace, project, limit: 1, expires: null, targets: [] });
  });
  await assert.rejects(applicationClient(c)('/v1/nodes'), /scope mismatch/);
  assert.deepEqual(paths, [hub + '/session']);
});

test('benchmarks cannot share a slot with a live lease, including another job', async () => {
  const here = { id: 'a', slots: 4, active: 0, status: 'idle', inventory: {}, location: 'local' };
  const job = {
    id: 'j',
    allowed: ['a'],
    total: 4,
    leases: {},
    parts: {},
    attempts: {},
    kind: 'job',
    requirements: { type: 'benchmark' },
  };
  const other = {
    ...job,
    id: 'k',
    total: 1,
    leases: { 0: { unitId: 'a', until: 5000 } },
    requirements: { type: 'standard' },
  };
  assert.equal(await choose({ now: 100, jobs: [job, other] }, here, [here]), undefined);
  other.requirements.type = 'benchmark';
  job.requirements.type = 'standard';
  assert.equal(await choose({ now: 100, jobs: [job, other] }, here, [here]), undefined);
});
