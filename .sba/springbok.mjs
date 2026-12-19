import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeSbaRequest } from './deployer.mjs';

function parseCliArgs(argv) {
  if (argv.length !== 4) {
    process.exit(1);
  }
  let requestPath = null;
  let resultPath = null;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const val = argv[i + 1];
    if (flag === '-RequestPath' && typeof val === 'string' && val && requestPath === null) {
      requestPath = val;
    } else if (flag === '-ResultPath' && typeof val === 'string' && val && resultPath === null) {
      resultPath = val;
    } else {
      process.exit(1);
    }
  }
  if (!requestPath || !resultPath) {
    process.exit(1);
  }
  return { requestPath: resolve(requestPath), resultPath: resolve(resultPath) };
}

function writeResultAtomically(resultPath, payload) {
  mkdirSync(dirname(resultPath), { recursive: true });
  const tmpPath = `${resultPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8' });
    renameSync(tmpPath, resultPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function main() {
  const { requestPath, resultPath } = parseCliArgs(process.argv.slice(2));
  const sbaDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(sbaDir, '..');
  const manifest = JSON.parse(readFileSync(join(sbaDir, 'manifest.json'), 'utf8'));
  const request = JSON.parse(readFileSync(requestPath, 'utf8'));

  const result = await executeSbaRequest({
    repoRoot,
    manifest,
    request,
    env: process.env,
  });

  writeResultAtomically(resultPath, result);
  if (result.status === 'failed' || result.status === 'unknown') {
    process.exitCode = 1;
  }
}

main().catch(() => {
  process.exitCode = 1;
});
