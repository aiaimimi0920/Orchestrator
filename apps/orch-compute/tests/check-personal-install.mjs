// Explicit, local-only probe. Never issue a grant, contact Hub or write Forge scores.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { frames, receiver, sha } from '../wire.mjs';

if (process.platform !== 'win32' || !/^C:\\/i.test(process.env.LOCALAPPDATA)) throw Error('Expected Windows profile');
const mode = process.argv[2];
if (mode && !['--otter-candidate', '--otter'].includes(mode)) throw Error('Unexpected probe mode');
const root = join(process.env.LOCALAPPDATA, 'Orchestrator', mode ? 'OtterForge' : 'PersonalForge');
const cwd = join(root, 'projects', 'Judge');
const path = join(root, 'evaluator.json');
if (realpathSync(cwd) !== cwd || realpathSync(path) !== path || readFileSync(join(cwd, 'compute.path'), 'utf8') !== path)
  throw Error('Unexpected evaluator installation');
function privateJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw Error('Invalid private configuration'); }
}
const { key, profiles, dependencies } = privateJson(path);
const candidate = mode === '--otter-candidate';
const { binary: target, slots } = privateJson(join(cwd, 'compute.slots'));
if (mode && (target !== 'C:\\Program Files\\nodejs\\node.exe' || slots !== 1)) throw Error('Unexpected Otter policy');
// A candidate probe checks only the private adapter and WSL, never claims the pinned runtime is installed.
const binary = candidate ? join(root, 'candidate', 'node.exe') : target;
if (realpathSync(binary) !== realpathSync(process.execPath)) throw Error('Unexpected Node runtime');
const scope = randomUUID(), version = randomUUID();
for (const [language, files] of Object.entries({
  python: { 'main.py': 'print(6*7)' },
  cpp: { 'main.cpp': '#include <cstdio>\nint main(){std::puts("42");}' },
  rust: { 'main.rs': 'fn main(){println!("42");}' },
})) {
  const source = { language, files };
  const task = {
    scope, version, job: randomUUID(), owner: 'installation-check', stage: 'dev', leaseSeconds: 45,
    source, sourceHash: sha(JSON.stringify(source)), image: profiles.standard,
    environment: sha(JSON.stringify([profiles, dependencies])),
    problem: { type: 'standard', profile: 'standard', timeMs: 3000, dependencies: [] },
    test: { input: '', expected: '42' },
  };
  for (const index of [0, 1]) {
    const id = randomBytes(16).toString('hex');
    const blocks = frames(key, id, { ...task, index });
    if (blocks.length !== 1) throw Error('Unexpected sample size');
    const result = spawnSync(binary, ['task.mjs', ...blocks[0]], {
      cwd, windowsHide: true, encoding: 'utf8', timeout: 150000,
    });
    if (result.status !== 0) throw Error(`Installed adapter failed: ${language} #${index+1}`);
    const events = result.stdout.split(/\r?\n/).map(receiver(key, id)).filter(Boolean);
    const last = events.at(-1);
    if (last?.report?.status !== 'ok' || last.report.score !== 1 || last.hit !== Boolean(index))
      throw Error(`Unexpected sandbox or cache result: ${language} #${index+1}`);
    console.log(JSON.stringify({ local: true, candidate, language, slots, score: last.report.score, hit: last.hit }));
  }
}
