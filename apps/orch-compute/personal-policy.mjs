// The controller supervises only the first evaluator. A second one belongs to
// the Otter owner and must already have its own Loom pairing and private key.
const binary = /^C:[\\/](?:Program Files[\\/]nodejs|Users[\\/][\w-]+[\\/]scoop[\\/]apps[\\/]nodejs\d*[\\/]current)[\\/]node\.exe$/i;

export function personalPolicy(config, pairing = false) {
  const { policies, application } = config;
  if (config.personal !== true || config.gce || config.hubToken || !config.hubTokenFile ||
      config.hub !== 'https://orch.yamiyu.com/auth/application' || config.forge !== 'https://forge.aiaimimi.com' ||
      !/^[a-f0-9]{64}$/.test(application?.workspace) || !Array.isArray(policies) ||
      ![1, 2].includes(policies.length) || (pairing && policies.length !== 1) ||
      !/^personal-[a-f0-9]{16}$/.test(policies[0]?.node) || policies[0].workspace !== 'Judge' ||
      (policies.length === 2 && (!/^orch-loom-[a-f0-9]{64}$/.test(policies[1]?.node) ||
        !['Judge', 'build'].includes(policies[1].workspace) || policies[0].key === policies[1].key)) ||
      policies.some(p => p.location !== 'local' || p.approveEvaluator !== true ||
        !binary.test(p.nodeBinary) || !/^[a-f0-9]{64}$/.test(p.key) ||
        !Number.isInteger(p.slots) || p.slots < 1) ||
      application.limit > 16 || application.limit !== policies.reduce((sum, p) => sum + p.slots, 0))
    throw Error('invalid personal configuration');
  return policies[0];
}

// A valid application grant identifies a target, not its current execution mode.
// Losing the dedicated evaluator on reconnect must not expose a generic build host.
export function personalHosts(policies, hosts, now = Date.now()) {
  return hosts.filter(host => {
    const policy = policies.find(p => p.node === host.node_id);
    const tags = host.tags, slots = host.metrics?.max_concurrency;
    if (!policy || host.online !== true || !Number.isSafeInteger(host.last_heartbeat_ms) ||
        Math.abs(now - host.last_heartbeat_ms) > 60000 || !Array.isArray(tags) ||
        !tags.every(t => typeof t === 'string') || !Number.isInteger(slots) || slots < 1 || slots > policy.slots ||
        !Array.isArray(host.workspaces) || host.workspaces.length !== 1 || host.workspaces[0]?.project_id !== policy.workspace)
      return false;
    const otter = policy !== policies[0];
    return tags.includes('loom-managed-v1') === otter && tags.includes('loom-otter-v1') === otter &&
      (otter || host.workspaces[0].is_primary_worktree === true) &&
      !tags.some(t => t === 'loom-output-v1' || t === 'loom-bundle-v1' || t.startsWith('herdr:')) &&
      tags.filter(t => t.startsWith('loom-eval-v1:')).length === 1 &&
      tags.includes(`loom-eval-v1:${policy.slots}:${policy.nodeBinary}`);
  });
}
