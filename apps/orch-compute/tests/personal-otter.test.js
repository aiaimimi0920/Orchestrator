import test from 'node:test';
import assert from 'node:assert/strict';
import { personalPolicy, personalHosts } from '../personal-policy.mjs';
import { challenge } from '../authorize.mjs';
import { projectUnits } from '../controller.js';

function fixture() {
  const first = { node: 'personal-' + '1'.repeat(16), workspace: 'Judge', location: 'local',
    slots: 2, key: 'a'.repeat(64), approveEvaluator: true, profiles: {}, memoryMB: 512,
    nodeBinary: 'C:\\Users\\owner\\scoop\\apps\\nodejs22\\current\\node.exe' };
  const second = { ...first, node: 'orch-loom-' + '2'.repeat(64), key: 'b'.repeat(64),
    slots: 1, nodeBinary: 'C:\\Program Files\\nodejs\\node.exe' };
  return { personal: true, project: '11111111-1111-1111-1111-111111111111',
    hub: 'https://orch.yamiyu.com/auth/application', forge: 'https://forge.aiaimimi.com',
    hubTokenFile: 'C:\\private\\grant-next', application: { workspace: 'c'.repeat(64), limit: 3 },
    policies: [first, second] };
}

test('personal operator supervises only PC1 and requests both exact application targets', () => {
  const c = fixture();
  assert.equal(personalPolicy(c), c.policies[0]);
  assert.throws(() => personalPolicy(c, true), /invalid personal/);
  const grant = challenge(c.hub, c.policies, { ...c.application, project: c.project });
  assert.ok(grant.code.endsWith('.3.' + c.policies.map(p => [p.node, p.workspace, p.nodeBinary].join('|')).join(';')));
  c.policies.pop(); c.application.limit = 2;
  assert.equal(personalPolicy(c, true), c.policies[0]);
});

test('refuse other machines, shared keys, ambiguous paths and excess permissions before authorization', () => {
  for (const change of [
    c => c.policies.reverse(), c => c.policies.push(c.policies[1]), c => c.gce = {},
    c => c.application.limit++, c => c.application.limit--, c => c.policies[1].slots = '1',
    (c, p) => p.key = c.policies[0].key, (c, p) => p.location = 'cloud',
    (c, p) => p.node = 'orch-cloud-' + '2'.repeat(64), (c, p) => p.node = 'orch-loom-short',
    (c, p) => p.approveEvaluator = false, (c, p) => p.workspace = 'other',
    (c, p) => p.nodeBinary = 'C:/temp/node.exe', (c, p) => p.nodeBinary = '/usr/bin/node',
  ]) {
    const c = fixture(); change(c, c.policies[1]);
    assert.throws(() => personalPolicy(c), /invalid personal/);
  }
});

test('mixed roster drops stale or reconfigured PC2 without losing the two local slots', () => {
  const { policies } = fixture(), now = Date.now();
  const hosts = policies.map((p, i) => ({ node_id: p.node, online: true, last_heartbeat_ms: now,
    tags: [`loom-eval-v1:${p.slots}:${p.nodeBinary}`, ...(i ? ['loom-managed-v1', 'loom-otter-v1'] : [])],
    workspaces: [{ project_id: p.workspace, is_primary_worktree: !i }],
    metrics: { max_concurrency: p.slots, free_mem_mib: 16384, free_disk_gib: 32, cpu_usage_pct: 10, active_tasks: 0 } }));
  const slots = rows => projectUnits(policies, personalHosts(policies, rows, now), new Map(), new Map(), now).map(u => u.slots);
  assert.deepEqual(slots(hosts), [2, 1]);
  for (const change of [h => h.online = false, h => h.last_heartbeat_ms -= 60001, h => h.last_heartbeat_ms += 60001,
    h => h.tags.pop(), h => h.tags.splice(1, 1), h => h.tags.shift(), h => h.tags.push(h.tags[0]),
    h => h.tags.push('loom-output-v1'), h => h.tags.push('loom-bundle-v1'), h => h.tags[0] += '.other',
    h => h.workspaces[0].project_id = 'build', h => h.metrics.max_concurrency = 2, h => h.tags = null]) {
    const peer = structuredClone(hosts[1]); change(peer);
    assert.deepEqual(slots([hosts[0], peer]), [2]);
  }
  assert.deepEqual(slots(hosts), [2, 1]);
});
