import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, execute, guard } from '../budget.js';
import { gce } from '../gce.js';
const spec = { node: 'orch-cloud-demo', instanceId: '42', maxSeconds: 10, reserveMicros: 30 };
const policy = {
  enabled: true,
  expires: 30000,
  creditMicros: 50,
  budgetMicros: 55,
  idleSeconds: 1,
  statement: { validUntil: 29000, balanceMicros: 55, billedMicros: 0, reservedAt: 0 },
};
test('explicit activation, reservation on disk before provider writes, stop without refund', async (t) => {
  assert.throws(() =>
    gce({ ...spec, projectId: 'project', zone: 'zone', instance: 'vm', ledger: process.cwd() }, {}),
  );
  const vm = {
    id: '42',
    labels: { 'orch-node': spec.node },
    status: 'TERMINATED',
    scheduling: { instanceTerminationAction: 'STOP', maxRunDuration: { seconds: 10 } },
  };
  let writes = 0;
  const g = guard(':memory:', spec, async (path) => {
    if (!path) return vm;
    assert.equal(g.read().spent, 30);
    assert.equal(g.read().phase, 'pending');
    assert.ok(path.endsWith(g.read().operation));
    vm.status = path.startsWith('/start?') ? 'RUNNING' : 'TERMINATED';
    writes++;
    return { targetId: '42' };
  });
  t.after(g.close);
  for (const p of [
    { ...policy, enabled: false },
    { ...policy, idleSeconds: -1 },
    { ...policy, statement: null },
  ])
    assert.equal((await g.reconcile(p, true, false, 1)).phase, 'stopped');
  assert.equal((await g.reconcile(policy, true, true, 1)).phase, 'stopped');
  assert.equal((await g.reconcile(policy, true, false, 1)).phase, 'running');
  assert.equal((await g.reconcile(policy, false, true, 1001)).phase, 'running');
  assert.equal((await g.reconcile(policy, false, false, 2001)).phase, 'stopped');
  assert.equal((await g.reconcile(policy, true, false, 2002)).phase, 'stopped');
  assert.equal(writes, 2);
});
test('ambiguous operation is held until provider readback and matching owner receipt', async (t) => {
  let calls = 0;
  const g = guard(':memory:', spec, async () => {
    if (!calls++) throw Error('lost');
    return { id: '42', labels: { 'orch-node': spec.node }, status: 'TERMINATED' };
  });
  t.after(g.close);
  await assert.rejects(g.reconcile(policy, true, false, 100));
  const s = await g.reconcile(policy, true, false, 101);
  assert.equal(s.phase, 'unknown');
  assert.equal(calls, 1);
  await assert.rejects(g.confirm('other'));
  assert.equal((await g.confirm(s.operation)).phase, 'stopped');
  assert.equal(g.read().spent, 30);
});
test('budget is reserved before start, expired leases stop, unknown never replays', () => {
  const vm = { phase: 'stopped', maxSeconds: 10, reserveMicros: 20 },
    pool = {
      expires: 20000,
      budgetMicros: 50,
      creditMicros: 30,
      spent: 10,
      statement: { validUntil: 20000, balanceMicros: 30, billedMicros: 0, reservedAt: 0 },
    };
  assert.equal(decide({ ...pool, statement: undefined }, vm, 10, true, false), null);
  assert.equal(decide({ ...pool, needsReceipt: true }, vm, 10, true, false), null);
  assert.equal(decide(pool, vm, 10, true, false), 'start');
  assert.equal(decide({ ...pool, spent: 11 }, vm, 10, true, false), null);
  assert.equal(decide(pool, { ...vm, phase: 'running' }, 20001, false, true), 'stop');
  assert.equal(decide(pool, { ...vm, phase: 'unknown' }, 1, true, false), null);
  assert.equal(decide({ ...pool, paused: true }, vm, 10, true, false), null);
  assert.equal(decide({ ...pool, paused: true }, { ...vm, phase: 'running' }, 10, true, true), 'stop');
});
test('cloud driver refuses mismatched labels and missing automatic stop', async () => {
  let writes = 0;
  const vm = { action: 'start', node: 'node', instanceId: '42', maxSeconds: 30 };
  for (const labels of [{}, { 'orch-node': 'node' }])
    await assert.rejects(() =>
      execute(vm, async (path) => {
        if (path) writes++;
        return { id: '42', labels, status: 'TERMINATED' };
      }),
    );
  assert.equal(writes, 0);
});
