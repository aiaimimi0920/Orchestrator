import { readFileSync } from 'node:fs';
import { client } from './hub.js';
import { buildIdentity } from './wire.mjs';

// Re-read the private file at directory refresh, not between submit and approve.
export function applicationClient(config) {
  const { application: app, project, policies, hub, hubTokenFile } = config;
  const token = () => (hubTokenFile ? readFileSync(hubTokenFile, 'utf8').trim() : config.hubToken);
  let credential = token(),
    request = client(hub, credential),
    verified = false;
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
  return Object.assign(
    async (path, body) => {
      if (path === '/v1/nodes') {
        const next = token();
        if (next !== credential) {
          verified = false;
          request = client(hub, next);
          credential = next;
        }
      }
      if (!verified) {
        if (request.project !== project || request.workspace !== app.workspace)
          throw Error('application identity mismatch');
        const info = await request('/session');
        if (
          info.project !== project ||
          info.workspace !== app.workspace ||
          info.scope !== 'application' ||
          info.expires !== null ||
          info.limit !== app.limit ||
          JSON.stringify(info.targets) !== JSON.stringify(targets)
        )
          throw Error('application scope mismatch');
        verified = true;
      }
      return request(path, body);
    },
    { project },
  );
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
      return (result) => {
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
        entries.set(address, { binary, resident: new Set([p.node]), expires: Date.now() + 600000 });
        if (entries.size > 64) entries.delete(entries.keys().next().value);
      };
    },
  };
}
