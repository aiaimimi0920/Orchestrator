import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const sha = (data) => createHash('sha256').update(data).digest('hex');
export async function downloadObject(url, { size, digest, capability }, request = fetch) {
  const headers = { Authorization: 'Bearer ' + capability, 'X-Transfer-Id': randomBytes(32).toString('base64url') };
  const bytes = Buffer.alloc(size);
  let n = 0;
  for (let attempt = 0; attempt < 5 && n < size; attempt++) {
    const part = n ? { ...headers, Range: `bytes=${n}-` } : headers;
    const res = await request(url, { headers: part, redirect: 'error', signal: AbortSignal.timeout(30000) })
      .catch(() => null);
    if (!res) continue;
    if (res.status !== (n ? 206 : 200) || res.headers.has('Content-Encoding') ||
        Number(res.headers.get('Content-Length')) !== size - n ||
        (n && res.headers.get('Content-Range') !== `bytes ${n}-${size-1}/${size}`))
      throw Error('invalid object range');
    const stream = res.body.getReader();
    for (;;) {
      const chunk = await stream.read().catch(() => null);
      if (!chunk || chunk.done) break;
      bytes.set(chunk.value, n);
      n += chunk.value.length;
    }
  }
  if (n !== size || sha(bytes) !== digest) throw Error('incomplete object');
  const ack = await request(url + '/finish', { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!ack.ok || !(await ack.json()).finished) throw Error('object acknowledgment failed');
  return bytes;
}
// Preserve source and SDK insertion order. Never include runtime parameters, cases or results.
export function buildIdentity(t) {
  const p = t.problem;
  const standard =
    t.leaseSeconds === 45 &&
    ['dev', 'official'].includes(t.stage) &&
    p.profile === 'standard' &&
    p.type === 'standard' &&
    p.policy !== 'benchmark' &&
    (p.steps ?? 1) === 1;
  const key = sha(
    JSON.stringify([
      t.scope,
      t.owner,
      standard ? t.version : t.job,
      t.environment,
      t.image,
      t.source.language,
      t.source.files,
      p.sdk,
      p.dependencies,
      p.timeMs,
    ]),
  );
  return {
    key,
    transfer:
      standard && ['cpp', 'rust'].includes(t.source.language) && !!t.scope && !!t.owner && !!t.version,
  };
}
export function seal(key, purpose, data) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  cipher.setAAD(Buffer.from('orch.compute.v1:' + purpose));
  const bytes = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
}
export function open(key, purpose, value) {
  const bytes = Buffer.from(value, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from('orch.compute.v1:' + purpose));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}
export const encode = (obj) => gzipSync(JSON.stringify(obj), { level: 2 });
export const decode = (data) => JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 * 1024 }));
export function frames(key, id, payload) {
  const data = encode(payload),
    count = Math.ceil(data.length / 16000);
  if (count > 1024) throw Error('compute input too large');
  const hash = sha(data),
    expires = Date.now() + 1800000;
  return Array.from({ length: count }, (_, i) => {
    const header = [id, i, count, expires, hash].join('.');
    const body = seal(key, header, data.subarray(i * 16000, i * 16000 + 16000));
    return [header, ...body.match(/.{1,7000}/g)];
  });
}
export function receiver(key, id) {
  let pending = '',
    sequence = 0;
  return (line) => {
    if (!line.startsWith('OC1:')) return;
    const match = /^OC1:(\d+):([+.]):([a-zA-Z0-9_-]+)$/.exec(line);
    if (!match || Number(match[1]) !== sequence || pending.length > 600000)
      throw Error('invalid compute frame');
    pending += match[3];
    if (match[2] === '+') return;
    const event = decode(open(key, `result:${id}:${sequence++}`, pending));
    pending = '';
    return event;
  };
}
