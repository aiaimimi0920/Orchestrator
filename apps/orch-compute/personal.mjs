import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { applicationClient } from './managed.mjs';
import { personalPolicy } from './personal-policy.mjs';

export function pairingCode(config, input) {
  const parts = /^([a-f0-9]{64})\.(orch_pair_[a-f0-9]{24})$/.exec(input.trim());
  if (config.personal !== true || !parts || parts[1] !== config.application?.workspace)
    throw Error('invalid personal workspace or pairing code');
  return parts[2];
}

// A single limited-user controller owns its evaluator via stdin. No second
// background service, command-line credentials or unscoped fallback node.
export async function personalNode(config, pair) {
  if (!config.personal) return;
  const policy = personalPolicy(config, Boolean(pair));
  const dir = resolve(dirname(config.hubTokenFile));
  if (process.platform !== 'win32' || !/^C:[\\/]/i.test(config.hubTokenFile) ||
      dir !== resolve(process.env.LOCALAPPDATA, 'Orchestrator/PersonalForge'))
    throw Error('invalid personal configuration');
  if (pair && !/^orch_pair_[a-f0-9]{24}$/.test(pair)) throw Error('invalid pairing');
  const child = spawn(join(dir, 'orch-node.exe'), ['--evaluator', 'supervised', '--node-id', policy.node,
    '--hub', `https://orch.yamiyu.com/w/${config.application.workspace}`, '--projects-root', join(dir, 'projects'),
    '--state-file', join(dir, 'node-state.json'), '--scratch-dir', join(dir, 'scratch'),
    ...(pair ? ['--pair-code', '-'] : [])], {cwd:dir, windowsHide:true, stdio:['pipe','ignore','ignore']});
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.stdin.on('error', () => child.stdin.destroy());
  if (pair) {
    child.stdin.end(pair + '\n');
    await once(child, 'spawn');
    if ((await closed) !== 0) throw Error('personal pairing failed');
    return;
  }
  const stop = async () => { child.stdin.end(); await closed; };
  try {
    await once(child, 'spawn');
    const api = applicationClient(config);
    for (let n=0; n<15 && child.exitCode === null; n++) {
      const nodes = await api('/v1/nodes');
      if (nodes.some(row => row.node_id === policy.node && row.online && row.metrics.max_concurrency &&
          row.tags.some(t => t.startsWith('loom-eval-v1:')))) return { stop, closed };
      await delay(1000);
    }
    throw Error('personal evaluator unavailable');
  } catch (error) { await stop(); throw error; }
}
if (import.meta.main) {
  if (process.stdin.isTTY) throw Error('pipe the one-time workspace pairing code via stdin');
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  await personalNode(config, pairingCode(config, readFileSync(0, 'utf8')));
  console.log('本机评测节点已配对');
}
