// Installed only in a dedicated, owner-controlled Orch workspace. One invocation per Hub task.
import { readFileSync } from 'node:fs';
import { isAbsolute, dirname, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { seal, open, encode, decode, sha } from './wire.mjs';

async function run([header, ...chunks]) {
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
  const { key, profiles, python, docker, dependencies = {} } = JSON.parse(readFileSync(path, 'utf8'));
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
  const task = decode(data),
    profile = task.problem.profile;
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
  const shared =
    task.leaseSeconds === 45 &&
    ['dev', 'official'].includes(task.stage) &&
    profile === 'standard' &&
    task.problem.type === 'standard' &&
    task.problem.policy !== 'benchmark' &&
    (task.problem.steps ?? 1) === 1;
  const k = sha(
    JSON.stringify([
      task.scope,
      task.owner,
      shared ? task.version : task.job,
      task.environment,
      image,
      task.source.language,
      task.source.files,
      task.problem.sdk,
      task.problem.dependencies,
      task.problem.timeMs,
    ]),
  );
  const row = db.prepare('SELECT data FROM cache WHERE k=?').get(k);
  const cache = row ? decode(open(key, 'cache:' + k, row.data)) : null;
  const env = { ...process.env };
  if (docker) {
    if (!isAbsolute(docker)) throw Error();
    env.PATH = dirname(docker) + delimiter + (env.PATH ?? '');
  }
  const child = spawn(python, ['-I', '-B', '-X', 'utf8', 'engine.py'], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.on('error', () => child.kill());
  child.stdin.end(JSON.stringify({ task, cache }));
  let sequence = 0,
    done = false;
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    const event = JSON.parse(line);
    if (done) throw Error();
    if (event.report) {
      done = true;
      if (cache) {
        // Do not round-trip an unchanged binary through Python and SQLite on every hit.
        event.resident = db.prepare('UPDATE cache SET at=? WHERE k=?').run(Date.now(), k).changes === 1;
      } else if (event.cache) {
        const value = seal(key, 'cache:' + k, encode(event.cache));
        if (value.length <= 24 * 1024 * 1024) {
          db.prepare('INSERT OR REPLACE INTO cache VALUES(?,?,?)').run(k, Date.now(), value);
          db.exec(`DELETE FROM cache WHERE k IN (SELECT k FROM (SELECT k,row_number() OVER w AS n,
            sum(length(data)) OVER w AS bytes FROM cache WINDOW w AS (ORDER BY at DESC,k)) WHERE n>4 OR bytes>25165824)`);
        }
        event.resident = !!db.prepare('SELECT 1 FROM cache WHERE k=?').get(k);
      }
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
