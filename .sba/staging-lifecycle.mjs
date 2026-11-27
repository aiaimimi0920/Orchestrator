const prefix = 'orch-staging/';
const rule = {
  id: 'orch-expire-staging-after-one-day', enabled: true, conditions: { prefix },
  deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } },
};

// Cloudflare replaces the entire ruleset. Initialize only the newly provisioned,
// instance-owned bucket, preserving its default multipart cleanup. Never rewrite
// a customized ruleset; an operator can add the required prefix rule separately.
export function stagingPlan(rules) {
  if (!Array.isArray(rules) || rules.some(r => !r || typeof r.enabled !== 'boolean' ||
      typeof r.id !== 'string' || typeof r.conditions?.prefix !== 'string')) return 'conflict';
  let covered = false;
  for (const r of rules) {
    if (!r.enabled || !r.deleteObjectsTransition) continue;
    const p = r.conditions.prefix, c = r.deleteObjectsTransition.condition;
    if (p === prefix && c?.type === 'Age' && c.maxAge === 86400) covered = true;
    else if (p.startsWith(prefix) || prefix.startsWith(p) ||
             p.startsWith('snapshots/') || 'snapshots/'.startsWith(p)) return 'conflict';
  }
  if (covered) return 'ready';
  if (rules.some(r => r.id === rule.id || r.conditions.prefix !== '' || !r.abortMultipartUploadsTransition ||
      r.deleteObjectsTransition || r.storageClassTransitions?.length)) return 'conflict';
  return [...rules, rule];
}
