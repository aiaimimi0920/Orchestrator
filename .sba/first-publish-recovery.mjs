import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const recoveryId = 'complete-unpublished-hub';
const errorCode = 'ORCH_R2_LIFECYCLE_UNVERIFIED';
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;

// One approved pre-publication receipt + independently observed bucket creation
// identity, not a general retry permission. Neither commitment contains secrets.
const reviewed = Object.freeze({
  request: 'ea07877a40acbca1842e3c0c24d2a248d12b720803daf36b40a7a6cf635e9a97',
  baseline: '4185db6d9fbd68da57e4f0006be473e5df42342e1715eeab57298cfc1f0fccf1',
});
export function matchesFirstPublish(request, proof = reviewed) {
  const c = request.context, prev = request.previous;
  if (request.action !== 'repair' || !prev || c?.repairId !== recoveryId || c.errorCode !== errorCode ||
      c.parentTaskId === request.taskId || !/^dc-[a-f0-9]{32}$/.test(c.parentTaskId) ||
      !Number.isSafeInteger(c.parentRunId) || !/^[a-f0-9]{64}$/.test(c.resultDigest) ||
      !isDeepStrictEqual(Object.keys(c).sort(), ['errorCode','parentRunId','parentTaskId','repairId','requestDigest','resultDigest'])) return false;
  const { context, ...rest } = request;
  const original = { ...rest, action: 'deploy', taskId: c.parentTaskId, previous: null,
    sourceSha: prev.sourceSha, applicationVersion: prev.applicationVersion };
  return c.requestDigest === proof.request && sha256(canonical(original)) === proof.request;
}

export async function sameEmptyBucket(request, cfToken, transport, proof = reviewed) {
  if (!matchesFirstPublish(request, proof)) return false;
  const c = request.context, { accountId, snapshotsBucket } = request.configuration;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${snapshotsBucket}`;
  const get = async suffix => {
    const res = await transport(url + suffix, { headers: { Authorization: `Bearer ${cfToken}` } });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return res.json().catch(() => null);
  };
  const info = await get('');
  const b = info?.result;
  if (info?.success !== true || b?.name !== snapshotsBucket || typeof b.creation_date !== 'string' ||
      sha256([c.parentTaskId, c.parentRunId, c.requestDigest, c.resultDigest, b.name, b.creation_date]) !== proof.baseline) return false;
  const page = await get('/objects?per_page=1');
  return page?.success === true && Array.isArray(page.result) && !page.result.length &&
    (page.result_info === undefined || page.result_info?.is_truncated === false && !page.result_info.cursor);
}
