import test from 'node:test';
import assert from 'node:assert/strict';
import { projectUnits, controller, wakeable } from '../controller.js';
import { telemetry, learn } from '../plan.js';
import { client, dispatch } from '../hub.js';
import { encode, receiver, seal, frames, open } from '../wire.mjs';

const key = '5'.repeat(64),
  policy = {
    node: 'pc',
    workspace: 'Judge',
    key,
    nodeBinary: 'node',
    profiles: { standard: 'sha256:' + key },
    location: 'local',
    memoryMB: 512,
  };
const host = {
  node_id: 'pc',
  online: true,
  workspaces: [{ project_id: 'Judge', is_primary_worktree: true }],
  last_heartbeat_ms: 90000,
  metrics: { max_concurrency: 1, active_tasks: 0, free_mem_mib: 2048, free_disk_gib: 12, cpu_usage_pct: 95 },
};
test('authorized workspace, heartbeat freshness, missing/recovered node and load', () => {
  const h = new Map(),
    r = new Map();
  const view = (hosts, now = 100000) => projectUnits([policy], hosts, h, r, now);
  assert.deepEqual(view([{ ...host, workspaces: [] }]), []);
  assert.deepEqual(view([{ ...host, node_id: 'other' }]), []);
  const [n] = view([host]);
  assert.equal(n.heartbeat, 90000);
  assert.equal(n.inventory.pressure, 'cpu');
  assert.ok(!JSON.stringify(n).includes(key));
  assert.deepEqual(view([host], 151000), []);
  assert.equal(view([{ ...host, last_heartbeat_ms: 155000 }], 155000)[0].inventory.recovering, true);
  r.set('pc', {});
  assert.equal(view([host])[0].status, 'busy');
});
test('an online cloud heartbeat cannot override a closed or unsettled budget guard', async () => {
  const node = 'orch-cloud-demo';
  for (const decision of [
    { phase: 'unknown' },
    { phase: 'stopped' },
    { phase: 'pending' },
    Promise.resolve({ phase: 'running' }),
  ]) {
    const driver = { policy: {}, guard: { node, reconcile: () => decision } };
    const c = controller(
      { policies: [{ ...policy, location: 'cloud', node }] },
      async () => [{ ...host, node_id: node, last_heartbeat_ms: Date.now() }],
      async ({ op, nodes }) => {
        assert.equal(op, 'sync');
        assert.equal(nodes[0].status, 'idle');
        const job = {
          id: 'queued',
          kind: 'job',
          created: Date.now(),
          total: 1,
          attempts: {},
          parts: {},
          leases: {},
          allowed: [nodes[0].id],
          requirements: { policy: 'cloud', type: 'standard', timeMs: 1000 },
        };
        return { now: Date.now(), jobs: [job] };
      },
      undefined,
      undefined,
      new Map([[node, driver]]),
    );
    assert.equal((await c.tick()).running, 0);
    await c.drain();
  }
});
test('only confirmed resident builds are warm; startup hints expire', () => {
  const h = {},
    samples = [{ ready: true, startupMs: 2000, requestMs: 200, cleanupMs: 100 }];
  for (const [status, resident] of [
    ['infra', true],
    ['ok', false],
  ])
    learn(h, { report: { status }, samples, resident }, 'a', 10000);
  assert.deepEqual(h.warm, []);
  assert.equal(telemetry({}, h, 11000).slow, true);
  learn(h, { report: { status: 'ok' }, samples, resident: true }, 'b', 12000);
  assert.deepEqual(h.warm, [{ job: 'b', at: 12000 }]);
  assert.equal(telemetry({}, h, 140000).slow, false);
});
test('encrypted frames bind purpose, sequence and transfer; no plaintext inputs', () => {
  const id = 'c'.repeat(32),
    secret = { source: 'sensitive source' };
  const [header, ...chunks] = frames(key, id, secret)[0];
  assert.ok(!chunks.join('').includes(secret.source));
  assert.throws(() => open(key, header + 'x', chunks.join('')));
  const read = receiver(key, id),
    line = 'OC1:0:.:' + seal(key, `result:${id}:0`, encode(secret));
  assert.deepEqual(read(line), secret);
  assert.throws(() => read(line));
  assert.throws(() => receiver(key, 'other')(line));
  assert.throws(() => client('http://external.invalid', 'token'));
});
test('completion interrupts a pending wait and a completion during sync is remembered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activity = wakeable();
  const pending = activity.idle(300);
  activity.notify();
  await pending;
  activity.notify();
  activity.notify();
  await activity.idle(300);
  let done = false;
  const next = activity.idle(300).then(() => {
    done = true;
  });
  await Promise.resolve();
  assert.equal(done, false);
  t.mock.timers.tick(300);
  await next;
});
test('single-step evaluations only pull output after terminal success', async () => {
  let id,
    reads = 0,
    polls = 0;
  const hub = async (path, input) => {
    if (input?.action === 'submit') {
      id = input.task.payload.args[1].split('.')[0];
      return {
        key: input.key,
        task: { task_id: 'task_single', state: 'running', req: { ...input.task, resource_leases: [] } },
      };
    }
    if (path.includes('/events')) {
      reads++;
      assert.equal(polls, 2);
      return [
        {
          task_id: 'task_single',
          seq: 1,
          stream: 'stdout',
          message: 'OC1:0:.:' + seal(key, `result:${id}:0`, encode({ report: { status: 'ok' } })),
        },
      ];
    }
    return { assigned_node_id: 'pc', state: ++polls === 1 ? 'running' : 'succeeded', exit_code: 0 };
  };
  const result = await dispatch(
    hub,
    policy,
    { problem: { steps: 1 } },
    () => {},
    () => {},
  );
  assert.equal(result.report.status, 'ok');
  assert.equal(reads, 1);
});
test('no policy autoapproval, denial is terminal, uncertain submit looks up once', async () => {
  const calls = [];
  let receipt;
  const hub = async (path, input) => {
    calls.push(input?.action ?? path);
    if (input?.action === 'submit') {
      receipt = {
        key: input.key,
        task: { task_id: 'task_a', state: 'awaiting_approval', req: { ...input.task, resource_leases: [] } },
      };
      throw Error('lost');
    }
    if (input?.action === 'lookup') return receipt;
    return { state: 'cancelled' };
  };
  await assert.rejects(
    dispatch(
      hub,
      policy,
      {},
      () => {},
      () => {},
    ),
    (e) => e.cancelled,
  );
  assert.deepEqual(calls, ['submit', 'lookup', '/v1/tasks/task_a']);
});
test('a different project sharing the same machine cannot cancel the owner task', async () => {
  const stop = new AbortController(),
    running = new Map([['pc', { owner: Symbol(), stop }]]);
  const c = controller(
    { policies: [policy] },
    async () => [host],
    async (x) => {
      assert.equal(x.nodes[0].status, 'busy');
      return { now: 100000, jobs: [] };
    },
    undefined,
    running,
  );
  host.last_heartbeat_ms = Date.now();
  await c.tick();
  assert.equal(stop.signal.aborted, false);
});
