import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { client } from './hub.js';
import { personalHosts, personalPolicy } from './personal-policy.mjs';
import { buildIdentity, sha, seal, open } from './wire.mjs';

export async function watchApplication(hub, activity, observe, signal) {
  if (!hub.project) return;
  let cursor;
  while (!signal.aborted) {
    try {
      const next = (await hub('/watch', { cursor }, signal)).cursor;
      if (!/^[\w-]{43}$/.test(next)) throw Error('invalid cursor');
      if (cursor !== next) activity.notify();
      cursor = next;
    } catch (e) {
      if (signal.aborted) return;
      observe({ error: e.status ?? 'watch unavailable' });
      await wait(4000, undefined, { signal }).catch((err) => {
        if (!signal.aborted) throw err;
      });
    }
  }
}

// Re-read the private file at directory refresh, not between submit and approve.
export function applicationClient(config) {
  if (config.personal) personalPolicy(config);
  const { application: app, project, policies, hub, hubTokenFile } = config;
  const token = () => (hubTokenFile ? readFileSync(hubTokenFile, 'utf8').trim() : config.hubToken);
  let credential = token(),
    request = client(hub, credential),
    verification;
  if (!app && !request.project) return request;
  if (
    !app ||
    !request.project ||
    request.workspace !== app.workspace ||
    request.project !== project ||
    config.gce ||
    !Number.isInteger(app.limit) ||
    app.limit < 1 ||
    app.limit > 16 ||
    policies.some((p) => p.location !== 'local' || p.node.startsWith('orch-cloud-')) ||
    policies.reduce((sum, p) => sum + (p.slots ?? 1), 0) > app.limit
  )
    throw Error('application policy mismatch');
  const targets = policies.map((p) => [p.node, p.workspace, p.nodeBinary]);
  const wrapped = Object.assign(
    async (path, body, signal) => {
      if (path === '/v1/nodes') {
        const next = token();
        if (next !== credential) {
          request = client(hub, next);
          verification = undefined;
          wrapped.wake = undefined;
          credential = next;
        }
      }
      const active = request;
      verification ??= (async () => {
        if (active.project !== project || active.workspace !== app.workspace)
          throw Error('application identity mismatch');
        const info = await active('/session');
        if (
          info.project !== project ||
          info.workspace !== app.workspace ||
          info.scope !== 'application' ||
          info.expires !== null ||
          info.limit !== app.limit ||
          JSON.stringify(info.targets) !== JSON.stringify(targets)
        )
          throw Error('application scope mismatch');
        if (active === request) wrapped.wake = info.wake;
      })().catch((error) => {
        if (active === request) verification = undefined;
        throw error;
      });
      await verification;
      if (active !== request) throw Error('application credential changed');
      const result = await active(path, body, signal);
      return config.personal && path === '/v1/nodes' ? personalHosts(policies, result) : result;
    },
    { project },
  );
  return wrapped;
}

// Authenticated binaries only, in this controller's memory. Never import a peer's
// files, runtime limits, parameters or verdict. Image IDs pin platform and toolchain.
export function artifacts() {
  const entries = new Map();
  return {
    prepare(p, t) {
      if (!p.trustGroup || p.location !== 'local') return;
      const { key, transfer } = buildIdentity(t);
      if (!transfer) return;
      const address = JSON.stringify([p.trustGroup, key]),
        entry = entries.get(address);
      t.share = key;
      if (entry && entry.expires > Date.now() && !entry.resident.has(p.node)) t.artifact = entry.binary;
      const remember = (result) => {
        if (result.peer && result.resident) entry?.resident.add(p.node);
        const binary = result.artifact;
        if (
          typeof binary !== 'string' ||
          !binary.length ||
          binary.length > 65536 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(binary)
        )
          return;
        entries.delete(address);
        entries.set(address, { binary, resident: new Set(result.remote ? [] : [p.node]), expires: Date.now() + 600000 });
        if (entries.size > 64) entries.delete(entries.keys().next().value);
        return true;
      };
      remember.miss = !entry || entry.expires <= Date.now();
      return remember;
    },
  };
}

// The bucket sees neither the artifact nor a reusable lookup key across bindings.
export async function sharedArtifact(cache, hub, binding, policy, input, observe) {
  const remember = cache.prepare(policy, input);
  if (!remember?.miss || !hub.project || input.scope !== hub.project || !/^[a-f0-9]{64}$/.test(binding))
    return remember;
  const key = sha(JSON.stringify(['orch.artifact.v1', binding, input.scope, policy.trustGroup]));
  const path = '/cache/' + sha(key + input.share);
  const fault = () => observe({ error: 'artifact cache unavailable' });
  try {
    const { value } = await hub(path);
    if (value) {
      if (typeof value !== 'string' || value.length > 90000) throw Error();
      const artifact = open(key, path, value).toString('utf8');
      if (!remember({ artifact, remote: true })) throw Error();
      input.artifact = artifact;
      return remember;
    }
  } catch { fault(); }
  return async (result) => {
    if (remember(result)) await hub(path, Buffer.from(seal(key, path, result.artifact))).catch(fault);
  };
}
