import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { evaluationTargets } from '../orch-cf-worker/account/evaluation-access.mjs';
import { personalPolicy } from './personal-policy.mjs';

export function challenge(hub, policies, application) {
  const url = new URL(hub);
  const scope = application ? 'application' : 'evaluation';
  if (
    hub !== url.origin + '/auth/' + scope ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
    throw Error('invalid evaluation endpoint');
  const targets = policies.map((p) => [p.node, p.workspace, p.nodeBinary].join('|')).join(';');
  const proof = randomBytes(32).toString('base64url'),
    until = Date.now() + 300000;
  const { workspace, project, limit } = application ?? {};
  if (
    application &&
    (!/^[a-f0-9]{64}$/.test(workspace) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(project) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 16 ||
      policies.some((p) => p.node.startsWith('orch-cloud-')))
  )
    throw Error('invalid application scope');
  const prefix = application ? `orch-application:${workspace}:${project}:${limit}` : 'orch-evaluation';
  const digest = createHash('sha256')
    .update(`${prefix}:${targets}:${url.origin}:${until}:${proof}`)
    .digest('base64url');
  const temporary = `eval.${until}.${digest}.${targets}`;
  const code = application ? `app.${until}.${digest}.${workspace}.${project}.${limit}.${targets}` : temporary;
  const expected = evaluationTargets(temporary);
  if (!expected || expected.length !== policies.length) throw Error('invalid evaluation targets');
  return {
    code,
    async exchange() {
      const r = await fetch(hub + '/exchange', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof, until, targets, workspace, project, limit }),
      });
      if (r.status === 202) return null;
      if (!r.ok) throw Error(`authorization HTTP ${r.status}`);
      const result = await r.json();
      if (
        result.scope !== scope ||
        JSON.stringify(result.targets) !== JSON.stringify(expected) ||
        (application
          ? result.workspace !== workspace ||
            result.project !== project ||
            result.limit !== limit ||
            !result.token?.startsWith(`orch_application_${workspace}.${project}.`) ||
            result.expires !== null
          : !result.token?.startsWith(`orch_evaluation_${until}.${digest}.`) ||
            !(result.expires > Date.now()))
      )
        throw Error('invalid evaluation grant');
      return result;
    },
  };
}

if (import.meta.main) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (config.personal) personalPolicy(config);
  if (!config.hubTokenFile || config.hubToken) throw Error('expected a new private hubTokenFile');
  const grant = challenge(
    config.hub,
    config.policies,
    config.application && { ...config.application, project: config.project },
  );
  if (process.argv[3] === '--browser') {
    if (!config.application || config.hub !== 'https://orch.yamiyu.com/auth/application') throw Error('invalid personal origin');
    const { spawnSync } = await import('node:child_process');
    const url = 'https://orch.yamiyu.com/#settings/' + encodeURIComponent(grant.code);
    const result = spawnSync('C:/Windows/explorer.exe', [url], { windowsHide: true });
    if (result.error) throw result.error;
  } else console.log('在 Hub 设置中核对节点、工作区与程序路径，确认以下公开授权码：\n' + grant.code);
  for (;;) {
    if (Date.now() > Number(grant.code.split('.')[1])) throw Error('authorization expired');
    await wait(2500);
    const result = await grant.exchange();
    if (!result) continue;
    writeFileSync(config.hubTokenFile, result.token, { flag: 'wx', mode: 0o600 });
    console.log(
      result.expires === null ? '已授权，直至撤销' : '已授权至 ' + new Date(result.expires).toISOString(),
    );
    break;
  }
}
