// Installed only in a dedicated, owner-controlled Orch workspace. One invocation per Hub task.
import { readFileSync, statfsSync } from 'node:fs';
import { isAbsolute, dirname, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { seal, open, encode, decode, sha, buildIdentity } from './wire.mjs';

// A dedicated WSL distribution need not mount the Windows drive. Supply only
// the installed adapter files, before the separate, untrusted job on stdin.
const bootstrap = `import sys,os,zipfile,json,runpy,io
archive=os.memfd_create('orch-adapter')
with zipfile.ZipFile(os.fdopen(os.dup(archive),'wb'),'w') as z:
    for name,text in json.loads(sys.stdin.buffer.readline()).items(): z.writestr(name,text)
sys.path.insert(0,'/proc/self/fd/'+str(archive))
sys.stdin=io.TextIOWrapper(sys.stdin.buffer,encoding='utf-8')
runpy.run_module('engine',run_name='__main__')`;

async function material(input, origin, key, id) {
  if (!input.capability) return input;
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
    !Number.isInteger(input.size) ||
    input.size < 29 ||
    input.size > 17 * 1024 * 1024 ||
    !/^orch_object_[\w.-]{180,220}$/.test(input.capability)
  )
    throw Error();
  const r = await fetch(origin + '/auth/application/objects', {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + input.capability },
  });
  if (!r.ok || Number(r.headers.get('Content-Length')) !== input.size || r.headers.has('Content-Encoding'))
    throw Error();
  const bytes = Buffer.alloc(input.size);
  let n = 0;
  for await (const data of r.body) {
    bytes.set(data, n);
    n += data.length;
  }
  if (n !== bytes.length || sha(bytes) !== input.digest) throw Error();
  return decode(open(key, 'object:' + id, bytes.toString('base64url')));
}

async function run([header, ...chunks]) {
  const scope = chunks.at(-1)?.startsWith('scope:') ? chunks.pop().slice(6) : undefined;
  if (!/^[a-f0-9]{32}\.\d{1,4}\.\d{1,4}\.\d{13}\.[a-f0-9]{64}$/.test(header)) throw Error();
  const [id, idx, size, time, hash] = header.split('.'),
    i = Number(idx),
    count = Number(size),
    expires = Number(time);
  if (
    i >= count ||
    count > 1024 ||
    expires < Date.now() ||
    expires > Date.now() + 1860000 ||
    chunks.length > 4
  )
    throw Error();
  const path = readFileSync('compute.path', 'utf8').trim();
  if (!isAbsolute(path)) throw Error();
  const {
    key,
    profiles,
    python,
    docker,
    dependencies = {},
    dataOrigin,
    wslDistro,
    cacheMB = 128,
    cacheEntries = 32,
  } = JSON.parse(readFileSync(path, 'utf8'));
  if (
    !Number.isInteger(cacheMB) ||
    cacheMB < 1 ||
    cacheMB > 2048 ||
    !Number.isInteger(cacheEntries) ||
    cacheEntries < 1 ||
    cacheEntries > 512
  )
    throw Error();
  if (!/^[a-f0-9]{64}$/.test(key) || !isAbsolute(python)) throw Error();
  const block = open(key, header, chunks.join(''));
  if (block.length > 16000) throw Error();
  const db = new DatabaseSync(path + '.sqlite');
  db.exec(`PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS pieces(id TEXT,idx INTEGER,until INTEGER,data TEXT,PRIMARY KEY(id,idx));
    CREATE TABLE IF NOT EXISTS cache(k TEXT PRIMARY KEY,at INTEGER,data TEXT)`);
  db.prepare('DELETE FROM pieces WHERE until<?').run(Date.now());
  db.prepare('INSERT INTO pieces VALUES(?,?,?,?)').run(id, i, expires, chunks.join(''));
  if (i + 1 < count) return;
  const rows = db.prepare('SELECT idx,data FROM pieces WHERE id=? ORDER BY idx').all(id);
  if (rows.length !== count) throw Error();
  const data = Buffer.concat(rows.map((r) => open(key, [id, r.idx, count, expires, hash].join('.'), r.data)));
  if (sha(data) !== hash) throw Error();
  db.prepare("UPDATE pieces SET data='' WHERE id=?").run(id);
  const task = await material(decode(data), dataOrigin, key, id),
    profile = task.problem.profile;
  if (scope !== undefined && task.scope !== scope) throw Error();
  if (!Object.hasOwn(profiles, profile) || !/^sha256:[a-f0-9]{64}$/.test(profiles[profile])) throw Error();
  const image = profiles[profile];
  if (task.image !== image || task.environment !== sha(JSON.stringify([profiles, dependencies])))
    throw Error();
  // Source and SDK insertion order matter. Never reuse runtime parameters, cases or verdicts.
  if (
    JSON.stringify([...(dependencies[profile] ?? [])].sort()) !==
    JSON.stringify([...(task.problem.dependencies ?? [])].sort())
  )
    throw Error();
  const { key: k, transfer } = buildIdentity(task);
  const row = db.prepare('SELECT data FROM cache WHERE k=?').get(k);
  const peer = transfer && task.share === k && !row && task.artifact;
  const cache = row
    ? decode(open(key, 'cache:' + k, row.data))
    : peer
      ? { binary: peer, params: {}, files: {}, timeMs: task.problem.timeMs ?? 3000 }
      : null;
  delete task.artifact;
  const env = { ...process.env };
  if (docker) {
    if (!isAbsolute(docker)) throw Error();
    env.PATH = dirname(docker) + delimiter + (env.PATH ?? '');
  }
  if (wslDistro && (process.platform !== 'win32' || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(wslDistro)))
    throw Error();
  const args = ['-I', '-B', '-X', 'utf8', 'engine.py'];
  let prelude = '';
  if (wslDistro) {
    args.pop();
    args.push('-c', bootstrap);
    args.unshift('-d', wslDistro, '--cd', '/', '--exec', '/usr/bin/python3');
    const installed = [
      'engine.py',
      ...['__init__', 'guest', 'judge', 'sandbox', 'verify'].map((f) => 'evaluator/' + f + '.py'),
    ];
    prelude =
      JSON.stringify(
        Object.fromEntries(installed.map((f) => [f, readFileSync(new URL(f, import.meta.url), 'utf8')])),
      ) + '\n';
  }
  const child = spawn(python, args, {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.on('error', () => child.kill());
  child.stdin.end(prelude + JSON.stringify({ task, cache }));
  let sequence = 0,
    done = false;
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (done) throw Error();
    if (event.report) {
      done = true;
      if (peer && event.report.status === 'ok') {
        event.peer = true;
        event.cache = cache;
      }
      if (row) {
        // Do not round-trip an unchanged binary through Python and SQLite on every hit.
        event.resident = db.prepare('UPDATE cache SET at=? WHERE k=?').run(Date.now(), k).changes === 1;
      } else if (event.cache) {
        const value = seal(key, 'cache:' + k, encode(event.cache));
        const disk = statfsSync(dirname(path));
        const budget = Math.min(cacheMB * 1024 * 1024, Math.floor((disk.bavail * disk.bsize) / 16));
        if (value.length <= budget) {
          db.prepare('INSERT OR REPLACE INTO cache VALUES(?,?,?)').run(k, Date.now(), value);
          db.prepare(
            `DELETE FROM cache WHERE k IN (SELECT k FROM (SELECT k,row_number() OVER w AS n,
            sum(length(data)) OVER w AS bytes FROM cache WINDOW w AS (ORDER BY at DESC,k)) WHERE n>? OR bytes>?)`,
          ).run(cacheEntries, budget);
        }
        event.resident = !!db.prepare('SELECT 1 FROM cache WHERE k=?').get(k);
      }
      if (
        transfer &&
        task.share === k &&
        !peer &&
        event.report.status === 'ok' &&
        event.cache?.binary?.length <= 65536
      )
        event.artifact = event.cache.binary;
      delete event.cache;
    }
    const msg = seal(key, `result:${id}:${sequence}`, encode(event));
    for (let at = 0; at < msg.length; at += 1000)
      console.log(`OC1:${sequence}:${at + 1000 < msg.length ? '+' : '.'}:${msg.slice(at, at + 1000)}`);
    sequence++;
  }
  if ((await exit) !== 0 || !done) throw Error();
}
run(process.argv.slice(2)).catch(() => {
  console.error('Orch workload failed');
  process.exitCode = 1;
});
