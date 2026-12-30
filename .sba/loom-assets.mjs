import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseManifest} from '../scripts/loom-publish.mjs';

export async function stageLoomAssets(config,release,request=fetch) {
  const {source,publisher,manifest}=release;
  if(!/^[a-f0-9]{40}$/.test(source)) throw Error('invalid package revision');
  const platform='windows-x86_64';
  const m=parseManifest(Buffer.from(JSON.stringify(manifest)),platform,publisher);
  if(m.size>24*1024*1024) throw Error('oversized static asset');
  const name=m.sha256+'.bin';
  const r=await request(`https://raw.githubusercontent.com/aiaimimi0920/Orchestrator/${source}/${name}`,
    {redirect:'error',signal:AbortSignal.timeout(90000)});
  if(r.status!==200) throw Error('missing release');
  let length=0;
  const chunks=[];
  for await(const bytes of r.body) {
    length+=bytes.length;
    if(length>m.size) throw Error('oversized release');
    chunks.push(bytes);
  }
  const binary=Buffer.concat(chunks);
  if(length!==m.size || createHash('sha256').update(binary).digest('hex')!==m.sha256 ||
     binary.toString('ascii',0,2)!=='MZ') throw Error('invalid release');
  const dir=join(config.assets.directory,'orch-packages');
  mkdirSync(dir);
  writeFileSync(join(dir,name),binary,{flag:'wx'});
  writeFileSync(join(dir,platform+'.json'),JSON.stringify(m)+'\n',{flag:'wx'});
  config.define.__ORCH_LOOM_ASSET__=JSON.stringify({name,size:m.size});
}

export const stagePinnedRelease=config=>stageLoomAssets(config,
  JSON.parse(readFileSync(new URL('./loom-release.json',import.meta.url),'utf8')));
