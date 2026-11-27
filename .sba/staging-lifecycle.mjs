const prefix = 'orch-staging/';
const rule = {
  id: 'orch-expire-staging-after-one-day', enabled: true, conditions: { prefix },
  deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } },
};

// R2 omits prefix on its default all-prefix multipart rule. Do not infer an
// empty prefix on deletion rules or on unrecognized condition objects.
export function effectivePrefix(r) {
  const c = r?.conditions;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return undefined;
  if (Object.keys(c).length === 1 && typeof c.prefix === 'string') return c.prefix;
  if (!Object.keys(c).length && r.id === 'Default Multipart Abort Rule' && r.enabled === true &&
      !r.deleteObjectsTransition && !r.storageClassTransitions?.length &&
      r.abortMultipartUploadsTransition?.condition?.type === 'Age' &&
      r.abortMultipartUploadsTransition.condition.maxAge === 604800) return '';
}

// Cloudflare replaces the entire ruleset. Initialize only the newly provisioned,
// instance-owned bucket, preserving its default multipart cleanup. Never rewrite
// a customized ruleset; an operator can add the required prefix rule separately.
export function stagingPlan(rules) {
  if (!Array.isArray(rules) || rules.some(r => !r || typeof r.enabled !== 'boolean' ||
      typeof r.id !== 'string' || effectivePrefix(r) === undefined)) return 'conflict';
  let covered = false;
  for (const r of rules) {
    if (!r.enabled || !r.deleteObjectsTransition) continue;
    const p = r.conditions.prefix, c = r.deleteObjectsTransition.condition;
    if (p === prefix && c?.type === 'Age' && c.maxAge === 86400) covered = true;
    else if (p.startsWith(prefix) || prefix.startsWith(p) ||
             p.startsWith('snapshots/') || 'snapshots/'.startsWith(p)) return 'conflict';
  }
  if (covered) return 'ready';
  if (rules.some(r => r.id === rule.id || effectivePrefix(r) !== '' || !r.abortMultipartUploadsTransition ||
      r.deleteObjectsTransition || r.storageClassTransitions?.length)) return 'conflict';
  return [...rules, rule];
}
