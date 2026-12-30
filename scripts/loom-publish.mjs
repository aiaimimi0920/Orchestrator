// This step uses only a separately provisioned public key. Never execute a
// candidate or copy an entire signing directory into the public web root.
import {createHash,createPublicKey,randomUUID,verify} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

function check(ok,why) {if(!ok) throw Error(why);}
function directory(path) {
  if(process.platform==='win32') check(!/^(?:[\\/]{2}|(?!c:)[a-z]:)/i.test(path),'expected local C: directory');
  const dir=resolve(path);
  if(process.platform==='win32') check(/^C:\\/i.test(dir),'expected local C: directory');
  const chain=[];
  for(let p=dir;;p=dirname(p)) {chain.push(p);if(dirname(p)===p) break;}
  for(const p of chain.reverse()) check(lstatSync(p).isDirectory(),'linked or missing directory');
  return dir;
}
function read(path,max) {
  const st=lstatSync(path);
  check(st.isFile() && st.nlink===1 && st.size>0 && st.size<=max,'invalid release file');
  const bytes=readFileSync(path);
  check(bytes.length===st.size,'release file changed');
  return bytes;
}
function base64(s,len) {
  check(typeof s==='string' && s.length===Math.ceil(len/3)*4,'invalid signing data');
  const bytes=Buffer.from(s,'base64');
  check(bytes.length===len && bytes.toString('base64')===s,'invalid signing data');
  return bytes;
}
export function parseManifest(bytes,target,key) {
  const m=JSON.parse(bytes.toString('utf8'));
  const {protocol,platform,version,size,sha256,signature}=m;
  check(protocol==='orch.loom-node.v1' && platform===target && Object.keys(m).length===6 &&
    typeof version==='string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version) &&
    Number.isSafeInteger(size) && size>0 && size<=64*1024*1024 && typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256),
    'invalid package manifest');
  const publisher=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:base64(key,32).toString('base64url')}});
  const message=Buffer.from(JSON.stringify([protocol,platform,version,size,sha256]));
  check(verify(null,message,publisher,base64(signature,64)),'unexpected publisher or signature');
  return {protocol,platform,version,size,sha256,signature};
}
function candidate(source,platform,key) {
  check(typeof platform==='string' && /^(windows|linux|macos)-(x86_64|aarch64)$/.test(platform),'invalid platform');
  const dir=directory(source);
  const manifest=parseManifest(read(join(dir,platform+'.json'),4096),platform,key);
  const binary=read(join(dir,manifest.sha256+'.bin'),manifest.size);
  check(binary.length===manifest.size && createHash('sha256').update(binary).digest('hex')===manifest.sha256,'package digest mismatch');
  return {manifest,binary};
}
function atomic(path,data) {
  const temp=path+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,data,{flag:'wx',flush:true});
  try {renameSync(temp,path);} catch(e) {unlinkSync(temp);throw e;}
}
function revision(m) {
  return m.version.split('.').reduce((v,n)=>v*1000000000n+BigInt(n),0n);
}
export function publish(source,platform,webRoot,key) {
  const {manifest:m,binary}=candidate(source,platform,key);
  const dest=join(directory(webRoot),'orch-packages');
  if(!lstatSync(dest,{throwIfNoEntry:false})) mkdirSync(dest);
  directory(dest);
  const lock=join(dest,'.publish.lock'),index=join(dest,platform+'.json'),path=join(dest,m.sha256+'.bin');
  mkdirSync(lock); // One publisher across platforms, including identical blobs.
  try {
    if(lstatSync(index,{throwIfNoEntry:false})) {
      const old=parseManifest(read(index,4096),platform,key);
      check(revision(m)>revision(old) || (m.version===old.version && m.sha256===old.sha256 && m.size===old.size),
        'downgrade or conflicting release');
    }
    if(!lstatSync(path,{throwIfNoEntry:false})) atomic(path,binary);
    check(read(path,m.size).equals(binary),'published blob mismatch');
    atomic(index,JSON.stringify(m)+'\n');
    return m;
  } finally {rmdirSync(lock);}
}

async function get(url,max,range,request) {
  const r=await request(url,{redirect:'error',signal:AbortSignal.timeout(60000),
    headers:{'Accept-Encoding':'identity',...(range?{Range:'bytes=0-0'}:{})}});
  check(r.status===(range?206:200) && (!range || r.headers.get('content-range')===`bytes 0-0/${max}`),'unexpected source response');
  // Fetch may transparently decompress a body that the Loom relay correctly refuses.
  const encoding=r.headers.get('content-encoding'),type=r.headers.get('content-type');
  check((encoding===null || /^identity$/i.test(encoding)) && !/^text\/html/i.test(type??''),'unexpected source representation');
  const chunks=[];let length=0;
  for await(const bytes of r.body) {
    length+=bytes.length;
    check(length<=(range?1:max),'oversized source response');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
export async function checkOrigin(source,platform,origin,key,request=fetch) {
  const url=new URL(origin);
  check(url.protocol==='https:' && [url.origin,url.origin+'/'].includes(origin),'expected HTTPS origin without credentials or path');
  const {manifest:m,binary}=candidate(source,platform,key);
  const base=url.origin+'/orch-packages/',blob=base+m.sha256+'.bin';
  const remote=parseManifest(await get(base+platform+'.json',4096,false,request),platform,key);
  check(remote.signature===m.signature,'source is not serving this release');
  check((await get(blob,m.size,true,request)).equals(binary.subarray(0,1)),'invalid range response');
  check((await get(blob,m.size,false,request)).equals(binary),'remote binary mismatch');
  return m;
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [mode,source,platform,dest,...extra]=process.argv.slice(2);
  check(['publish','check'].includes(mode) && dest && !extra.length,
    'loom-publish.mjs <publish|check> <signed-directory> <platform> <existing-web-root|https-origin>');
  const key=process.env.LOOM_ORCH_PACKAGE_KEY;
  const m=mode==='publish'?publish(source,platform,dest,key):await checkOrigin(source,platform,dest,key);
  console.log(JSON.stringify({mode,platform,version:m.version,size:m.size,sha256:m.sha256}));
}
