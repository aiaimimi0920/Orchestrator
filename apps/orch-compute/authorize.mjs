import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { evaluationTargets } from '../orch-cf-worker/account/evaluation-access.mjs';

export function challenge(hub, policies) {
  const url = new URL(hub);
  if (
    hub !== url.origin + '/auth/evaluation' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
    throw Error('invalid evaluation endpoint');
  const targets = policies.map((p) => [p.node, p.workspace, p.nodeBinary].join('|')).join(';');
  const proof = randomBytes(32).toString('base64url'),
    until = Date.now() + 300000;
  const digest = createHash('sha256')
    .update(`orch-evaluation:${targets}:${url.origin}:${until}:${proof}`)
    .digest('base64url');
  const code = `eval.${until}.${digest}.${targets}`;
  const expected = evaluationTargets(code);
  if (!expected || expected.length !== policies.length) throw Error('invalid evaluation targets');
  return {
    code,
    async exchange() {
      const r = await fetch(hub + '/exchange', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof, until, targets }),
      });
      if (r.status === 202) return null;
      if (!r.ok) throw Error(`authorization HTTP ${r.status}`);
      const result = await r.json();
      if (
        result.scope !== 'evaluation' ||
        JSON.stringify(result.targets) !== JSON.stringify(expected) ||
        !result.token?.startsWith(`orch_evaluation_${until}.${digest}.`) ||
        !(result.expires > Date.now())
      )
        throw Error('invalid evaluation grant');
      return result;
    },
  };
}

if (import.meta.main) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!config.hubTokenFile || config.hubToken) throw Error('expected a new private hubTokenFile');
  const grant = challenge(config.hub, config.policies);
  console.log('在 Hub 设置中核对节点、工作区与程序路径，确认以下公开授权码：\n' + grant.code);
  for (;;) {
    await wait(2500);
    const result = await grant.exchange();
    if (!result) continue;
    writeFileSync(config.hubTokenFile, result.token, { flag: 'wx', mode: 0o600 });
    console.log('已授权至', new Date(result.expires).toISOString());
    break;
  }
}
