// Local-only rehearsal: never imports the deployment driver or accepts an account/bucket argument.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {workerConfig} from '../worker-package.mjs';

const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const accountId='0'.repeat(32);
const cfg=name=>workerConfig(root,{accountId,workerName:`orch-${name}-hub`,snapshotsBucket:`orch-${name}-snapshots`,
  naccountClientId:`synthetic-${name}`});
// Only public restore-relevant fields. No env dump, real secret or authentication material.
function publicConfig(config) {
  const {name,account_id,vars,r2_buckets,durable_objects,migrations}=config;
  return {name,account_id,origin:vars.ORCH_APP_ORIGIN,client:vars.NACCOUNT_CLIENT_ID,r2_buckets,durable_objects,migrations};
}
const hash=data=>createHash('sha256').update(data).digest('hex');
const keys=[`accounts-v1/${'a'.repeat(64)}/snapshots/job/latest.bundle.json`,
  `orch-staging/accounts-v1/${'b'.repeat(64)}/orch-staging/run/input`, 'snapshots/legacy/latest.bundle.json'];

// Quiesced, bounded fixture, not online R2 export or a provider metadata backup.
async function inventory(bucket) {
  const rows=[],seen=new Set();let cursor;
  do {
    const page=await bucket.list({limit:1,cursor});
    for(const {key} of page.objects) {
      const item=await bucket.get(key);
      assert.ok(item&&item.size<=4096&&rows.length<10);
      rows.push({key,sha256:hash(Buffer.from(await item.arrayBuffer())),size:item.size,
        contentType:item.httpMetadata?.contentType??null,label:item.customMetadata?.label??null});
    }
    cursor=page.truncated?page.cursor:undefined;
    if(page.truncated){assert.ok(cursor&&!seen.has(cursor));seen.add(cursor);}
  } while(cursor);
  return rows;
}
async function copyVerified(src,dst,expected,afterPut=()=>{}) {
  assert.deepEqual(await inventory(src),expected,'source differs from independent baseline');
  assert.deepEqual(await inventory(dst),[],'never resume into an occupied destination');
  for(const row of expected) {
    const object=await src.get(row.key), bytes=await object.arrayBuffer();
    assert.equal(hash(Buffer.from(bytes)),row.sha256);
    await dst.put(row.key,bytes,{httpMetadata:object.httpMetadata,customMetadata:object.customMetadata});
    await afterPut();
  }
  assert.deepEqual(await inventory(dst),expected,'destination readback');
}

test('local R2 binding: paginated, identity-pinned backup survives reopen; incomplete restore cannot resume',async()=>{
  const base=join(root,'target','r2-rehearsal');
  mkdirSync(base,{recursive:true});assert.ok(realpathSync(base).startsWith(root+sep));
  const dir=mkdtempSync(join(base,'run-'));
  for(const key of ['TMP','TEMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','XDG_CONFIG_HOME']) process.env[key]=dir;
  process.env.WRANGLER_SEND_METRICS='false';
  const source=publicConfig(cfg('source')),preview=publicConfig(cfg('preview'));
  const srcName=source.r2_buckets[0].bucket_name,previewName=preview.r2_buckets[0].bucket_name;
  const buckets={SRC:srcName,BACKUP:'orch-fixture-offline-backup',PARTIAL:'orch-fixture-interrupted',PREVIEW:previewName};
  assert.equal(new Set(Object.values(buckets)).size,4);assert.notEqual(source.name,preview.name);
  // A separate bucket/Worker name alone does not isolate browser/OAuth side effects.
  assert.equal(preview.origin,source.origin,'re-review preview origin isolation if packaging changes');
  let mf;
  try {
    const {Miniflare,convertV4MiniflareOptions}=await import('miniflare');
    const open=()=>new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,modules:true,
      compatibilityDate:'2025-04-01',script:'export default {}',r2Buckets:buckets,
      resourcePersistencePath:join(dir,'r2'),outboundService:()=>new Response(null,{status:403})}));
    mf=open();
    let src=await mf.getR2Bucket('SRC'),backup=await mf.getR2Bucket('BACKUP');
    for(const [i,key] of keys.entries()) await src.put(key,i===2?'':Buffer.from([0,255,i]),
      {httpMetadata:{contentType:'application/octet-stream'},customMetadata:{label:`fixture-${i}`}});
    const rows=await inventory(src);
    assert.deepEqual(rows.map(r=>r.key).sort(),[...keys].sort());
    const manifest={source:{instanceId:`dc-${'1'.repeat(32)}`,taskId:`dc-${'2'.repeat(32)}`,
      sourceSha:'a'.repeat(40),resultDigest:'b'.repeat(64),config:source},rows};
    const bytes=JSON.stringify(manifest),pin=hash(bytes),path=join(dir,'manifest.json');
    writeFileSync(path,bytes,{flag:'wx'});await copyVerified(src,backup,rows);
    await mf.dispose();mf=open();
    const load=()=>{
      const saved=readFileSync(path);assert.equal(hash(saved),pin,'backup manifest changed');
      const decoded=JSON.parse(saved);assert.deepEqual(decoded.source,manifest.source);return decoded.rows;
    };
    src=await mf.getR2Bucket('SRC');backup=await mf.getR2Bucket('BACKUP');
    const partial=await mf.getR2Bucket('PARTIAL'),previewBucket=await mf.getR2Bucket('PREVIEW');
    await assert.rejects(copyVerified(backup,partial,load(),()=>{throw Error('interrupted after PUT');}),/interrupted/);
    assert.equal((await inventory(partial)).length,1);
    await assert.rejects(copyVerified(backup,partial,load()),/occupied/);
    writeFileSync(path,JSON.stringify({...manifest,source:{...manifest.source,config:preview}}));
    assert.throws(load,/manifest changed/);assert.deepEqual(await inventory(previewBucket),[]);
    writeFileSync(path,bytes);
    await copyVerified(backup,previewBucket,load());
    await previewBucket.delete(keys[0]);
    assert.deepEqual(await inventory(src),rows);assert.deepEqual(await inventory(backup),rows);
    await backup.delete(keys[1]);
    await assert.rejects(copyVerified(backup,previewBucket,load()),/source differs/);
  } finally {
    await mf?.dispose();
    assert.ok(realpathSync(dir).startsWith(realpathSync(base)+sep));rmSync(dir,{recursive:true,force:true});
  }
});
