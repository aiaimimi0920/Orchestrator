import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPairSync} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {packageNode} from '../../scripts/loom-package.mjs';
import {publish,checkOrigin} from '../../scripts/loom-publish.mjs';

const platform='windows-x86_64';
function fixture(t) {
  const tmp=realpathSync(tmpdir()),root=mkdtempSync(join(tmp,'loom-release-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),tmp);rmSync(root,{recursive:true});});
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64');
  const web=join(root,'www'),dest=join(web,'orch-packages');mkdirSync(web);
  const stage=(version,value)=>{
    const dir=mkdtempSync(join(root,'signed-')),bytes=Buffer.from(value);
    const manifest=packageNode(bytes,platform,version,privateKey);
    writeFileSync(join(dir,platform+'.json'),JSON.stringify(manifest)+'\n');
    writeFileSync(join(dir,manifest.sha256+'.bin'),bytes);
    writeFileSync(join(dir,'not-for-publication'),'private');
    return {dir,manifest};
  };
  return {stage,web,key,dest};
}

test('only verified blobs and monotone manifests reach the release directory',t=>{
  const {stage,web,key,dest}=fixture(t);
  const a=stage('1.9.0','one'),b=stage('1.10.0','two'),fork=stage('1.10.0','different');
  const run=p=>publish(p.dir,platform,web,key);
  assert.throws(()=>publish(a.dir,platform,web,Buffer.alloc(32).toString('base64')),/signature/);
  assert.throws(()=>publish(a.dir,'../escape',web,key),/platform/);
  run(a);run(a);run(b);
  assert.throws(()=>run(a),/downgrade/);assert.throws(()=>run(fork),/conflicting/);
  const bad=stage('2.0.0','three');
  writeFileSync(join(bad.dir,bad.manifest.sha256+'.bin'),'wrong');
  assert.throws(()=>run(bad),/digest/);
  assert.deepEqual(JSON.parse(readFileSync(join(dest,platform+'.json'))),b.manifest);
  assert.deepEqual(readdirSync(dest).sort(),[platform+'.json',a.manifest.sha256+'.bin',b.manifest.sha256+'.bin'].sort());
  mkdirSync(join(dest,'.publish.lock'));assert.throws(()=>run(b),/EEXIST/);
});

test('remote readback pins the exact release, checks Range and compares every byte without redirects',async t=>{
  const {stage,web,key,dest}=fixture(t),p=stage('3.0.0','verified');
  publish(p.dir,platform,web,key);
  let mode='good';
  const source=async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers['Accept-Encoding'],'identity');
    const bytes=readFileSync(join(dest,url.split('/').at(-1)));
    if(mode==='html' && url.endsWith('.bin')) return new Response(bytes.subarray(0,1),{status:206,
      headers:{'Content-Range':`bytes 0-0/${bytes.length}`,'Content-Type':'text/html; charset=utf-8'}});
    if(opts.headers.Range && mode!=='no-range') return new Response(bytes.subarray(0,1),{status:206,headers:{'Content-Range':`bytes 0-0/${bytes.length}`}});
    if(mode==='corrupt' && url.endsWith('.bin')) bytes[1]^=1;
    if(mode==='encoded' && url.endsWith('.bin')) return new Response(bytes,{headers:{'Content-Encoding':'gzip'}});
    return new Response(bytes);
  };
  const run=(origin='https://packages.example')=>checkOrigin(p.dir,platform,origin,key,source);
  assert.deepEqual(await run(),p.manifest);
  for(const bad of ['https://name@packages.example','https://packages.example/w','http://packages.example']) await assert.rejects(run(bad),/HTTPS/);
  mode='no-range';await assert.rejects(run(),/response/);
  for(mode of ['encoded','html']) await assert.rejects(run(),/representation/);
  mode='corrupt';await assert.rejects(run(),/mismatch/);
  publish(stage('3.0.1','verified').dir,platform,web,key);await assert.rejects(run(),/not serving/);
});
