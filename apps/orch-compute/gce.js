import { isAbsolute } from 'node:path';
import { guard } from './budget.js';

// Only for an explicitly enabled, pre-existing instance. No create/delete or arbitrary URLs.
export function gce(config, env = process.env) {
  const { projectId, zone, instance, node, ledger, policy } = config;
  if (
    ![projectId, zone, instance].every(
      (x) => typeof x === 'string' && /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(x),
    ) ||
    !isAbsolute(ledger) ||
    env.ORCH_ALLOW_GCE !== `${projectId}/${zone}/${instance}` ||
    !env.GOOGLE_ACCESS_TOKEN
  )
    throw Error('cloud operation not authorized');
  const url = `https://compute.googleapis.com/compute/v1/projects/${projectId}/zones/${zone}/instances/${instance}`;
  const call = async (suffix) => {
    const res = await fetch(url + suffix, {
      method: suffix ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + env.GOOGLE_ACCESS_TOKEN },
    });
    if (!res.ok) throw Error('provider response ' + res.status);
    return res.json();
  };
  return new Map([[node, { guard: guard(ledger, config, call), policy }]]);
}
