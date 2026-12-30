// Single-file packages: no archive paths, install scripts or executable URLs in the manifest.
import {createHash, createPrivateKey, sign} from 'node:crypto';
import {mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function packageNode(binary, platform, version, privateKey) {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw Error('expected Ed25519 key');
  if (!/^(windows|linux|macos)-(x86_64|aarch64)$/.test(platform)) throw Error('invalid platform');
  if (!/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version)) throw Error('expected major.minor.patch');
  if (!Buffer.isBuffer(binary) || !binary.length || binary.length > 64 * 1024 * 1024) throw Error('invalid size');
  const protocol = 'orch.loom-node.v1';
  const size = binary.length;
  const sha256 = createHash('sha256').update(binary).digest('hex');
  const message = JSON.stringify([protocol,platform,version,size,sha256]);
  const signature = sign(null,Buffer.from(message),privateKey).toString('base64');
  return {protocol,platform,version,size,sha256,signature};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, platform, version, output, ...extra] = process.argv.slice(2);
  if (!output || extra.length || process.stdin.isTTY) throw Error('loom-package.mjs <binary> <platform> <version> <new-output> (Ed25519 PEM on stdin)');
  if (statSync(path).size > 64 * 1024 * 1024) throw Error('oversized executable');
  const binary = readFileSync(path);
  const manifest = packageNode(binary,platform,version,createPrivateKey(readFileSync(0)));
  mkdirSync(output,{recursive:false});
  writeFileSync(join(output,manifest.sha256+'.bin'),binary,{flag:'wx'});
  writeFileSync(join(output,platform+'.json'),JSON.stringify(manifest)+'\n',{flag:'wx'});
  console.log(JSON.stringify({platform,version,sha256:manifest.sha256,size:manifest.size}));
}
