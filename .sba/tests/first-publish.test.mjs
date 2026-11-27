import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { recoveryId, matchesFirstPublish, sameEmptyBucket } from '../first-publish-recovery.mjs';
import { stagingPlan } from '../staging-lifecycle.mjs';
import { createProductionOps } from '../deployer.mjs';

const capturedDefault = { id: 'Default Multipart Abort Rule', enabled: true, conditions: {},
  abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } } };
test('R2 empty condition is accepted only for the known default; PUT preserves its full semantics', async () => {
  const [kept, added] = stagingPlan([capturedDefault]);
  assert.deepEqual(kept, capturedDefault);
  for (const changed of [{ id: 'other' }, { conditions: null }, { conditions: { unknown: '' } },
    { deleteObjectsTransition: added.deleteObjectsTransition }, { abortMultipartUploadsTransition: null }]) {
    assert.equal(stagingPlan([{ ...capturedDefault, ...changed }]), 'conflict');
  }
  let rules = [capturedDefault], writes = 0;
  const ops = createProductionOps({ env: {}, transport: async (_url, req) => {
    if (req.method === 'PUT') {
      writes++; const sent = JSON.parse(req.body).rules; assert.deepEqual(sent, [{ ...capturedDefault, conditions: { prefix: '' } }, added]);
      rules = [kept, added];
    }
    return Response.json({ success: true, result: { rules } });
  } });
  await ops.ensureStagingLifecycle({ accountId: 'a'.repeat(32), snapshotsBucket: 'fixture', cfToken: 'fixture' });
  assert.equal(writes, 1);
});

test('parent, target, bucket creation identity and a complete empty inventory must all match', async () => {
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const parentId = 'dc-' + 'a'.repeat(32), run = 410, result = 'c'.repeat(64);
  // This object has canonical key order (matching the SpringBok request digest).
  const original = { action: 'deploy', applicationId: 'test', applicationVersion: '0.1.0',
    configuration: { accountId: 'a'.repeat(32), snapshotsBucket: 'fixture' }, environment: 'test',
    previous: null, repository: 'test/fixture', schemaVersion: 3, sourceSha: 'e'.repeat(40), taskId: parentId };
  const req = { ...original, taskId: 'dc-' + 'b'.repeat(32), action: 'repair', sourceSha: 'f'.repeat(40), applicationVersion: '0.1.1',
    previous: { sourceSha: original.sourceSha, applicationVersion: original.applicationVersion },
    context: { repairId: recoveryId, parentTaskId: parentId, parentRunId: run, requestDigest: hash(original),
      resultDigest: result, errorCode: 'ORCH_R2_LIFECYCLE_UNVERIFIED' } };
  const date = '2026-01-01T00:00:00.000Z', proof = { request: hash(original),
    baseline: hash([parentId, run, hash(original), result, 'fixture', date]) };
  assert.equal(matchesFirstPublish(req, proof), true);
  assert.equal(matchesFirstPublish(req), false); // synthetic receipt cannot execute in production
  for (const mutated of [{ environment: 'other' }, { previous: { ...req.previous, sourceSha: req.sourceSha } },
    { configuration: { ...original.configuration, snapshotsBucket: 'elsewhere' } },
    { context: { ...req.context, preview: {} } }]) assert.equal(matchesFirstPublish({ ...req, ...mutated }, proof), false);
  const read = (request, when, list, info) => sameEmptyBucket(request, 'fixture', async url => Response.json(
    url.endsWith('/objects?per_page=1') ? { success: true, result: list, result_info: info } :
      { success: true, result: { name: 'fixture', creation_date: when } }), proof);
  assert.equal(await read(req, date, []), true);
  assert.equal(await read(req, date, [{ key: 'nonempty' }]), false);
  assert.equal(await read(req, date, [], { is_truncated: true }), false);
  assert.equal(await read(req, date + '0', []), false);
  for (const change of [{ resultDigest: 'd'.repeat(64) }, { parentRunId: 411 }])
    assert.equal(await read({ ...req, context: { ...req.context, ...change } }, date, []), false);
});
