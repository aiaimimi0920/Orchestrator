import { DatabaseSync } from 'node:sqlite';
import { sha } from './wire.mjs';

// Persist only performance hints. Leases and execution receipts are authoritative
// in Forge and Hub. No sources, binary, credential, verdict or identity in this DB.
export function historyStore(path, project) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS timing (id TEXT PRIMARY KEY, at INTEGER, data TEXT)`);
  const key = (p) => sha(JSON.stringify([project, p.node, p.profiles, p.dependencies ?? {}]));
  const read = db.prepare('SELECT data FROM timing WHERE id=? AND at BETWEEN ? AND ?');
  const write = db.prepare('INSERT OR REPLACE INTO timing VALUES (?,?,?)');
  db.prepare('DELETE FROM timing WHERE at<?').run(Date.now() - 300000);
  return {
    load(p, now = Date.now()) {
      const row = read.get(key(p), now - 300000, now);
      if (!row) return {};
      const { recoverUntil, samples } = JSON.parse(row.data);
      if (
        !Array.isArray(samples) ||
        samples.length > 3 ||
        !samples.every(
          (s) => Number.isFinite(s.at) && s.at <= now && Number.isFinite(s.ms) && s.ms >= 0 && s.ms <= 8000,
        )
      )
        throw Error('invalid startup history');
      return {
        samples,
        recoverUntil: Number.isFinite(recoverUntil) ? Math.min(now + 300000, recoverUntil) : 0,
      };
    },
    save(p, h) {
      const samples = (h.samples ?? []).slice(-3).map(({ at, ms }) => ({ at, ms }));
      write.run(key(p), Date.now(), JSON.stringify({ samples, recoverUntil: h.recoverUntil }));
    },
    close: () => db.close(),
  };
}
