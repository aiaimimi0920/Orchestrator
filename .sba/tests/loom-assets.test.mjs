import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {packageNode} from '../../scripts/loom-package.mjs';
import {stageLoomAssets} from '../loom-assets.mjs';
import {packageResponse} from '../../apps/orch-cf-worker/account/loom-assets.mjs';

test('stage an exact signed Windows release and serve only pinned names and valid ranges',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'signed-asset-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const publisher=Buffer.from(publicKey.export({format:'jwk'}).x,'base64url').toString('base64');
  const binary=Buffer.from('MZ0123');
  const manifest=packageNode(binary,'windows-x86_64','1.0.0',privateKey);
  const release={manifest,source:'a'.repeat(40),publisher},config={assets:{directory},define:{}};
  await assert.rejects(stageLoomAssets(config,{...release,manifest:{...manifest,version:'2.0.0'}},()=>assert.fail()),/signature/);
  await assert.rejects(stageLoomAssets(config,release,()=>new Response('MZ0124')),/invalid release/);
  await stageLoomAssets(config,release,(url,options)=>{
    assert.equal(options.redirect,'error');
    assert.ok(url.endsWith(`/${release.source}/${manifest.sha256}.bin`));
    return new Response(binary);
  });
  const pin=JSON.parse(config.define.__ORCH_LOOM_ASSET__);
  const assets={fetch:r=>{
    assert.equal(r.headers.has('Authorization'),false);
    return new Response(readFileSync(join(directory,new URL(r.url).pathname)));
  }};
  const get=(name,extra={})=>packageResponse(new Request('https://example.org/orch-packages/'+name,
    {headers:{Authorization:'private',...extra}}),assets,pin);
  assert.deepEqual(await (await get('windows-x86_64.json')).json(),manifest);
  assert.equal(await (await get(pin.name)).text(),'MZ0123');
  const range=await get(pin.name,{Range:'bytes=1-2'});
  assert.equal(range.status,206);
  assert.equal(range.headers.get('Content-Range'),'bytes 1-2/6');
  assert.equal(await range.text(),'Z0');
  for(const value of ['bytes=6-','bytes=2-1','bytes=0-1,3-4']) assert.equal((await get(pin.name,{Range:value})).status,416);
  for(const name of ['other.bin',pin.name+'?source=other','publisher.dpapi']) assert.equal((await get(name)).status,404);
});
