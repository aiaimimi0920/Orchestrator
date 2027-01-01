'use strict';
// Single-host request handler for an operator-owned TLS listener. Never load a
// driver, credential, host or journal location from an incoming request.
const {timingSafeEqual}=require('node:crypto');
const {isDeepStrictEqual:equal}=require('node:util');
const {lstat,open,realpath}=require('node:fs/promises');
const {isAbsolute,join,resolve}=require('node:path');
const {sha,check}=require('./io.cjs');
const {opaque}=require('./cold-wake.cjs');
const {binding,cents,readJson}=require('./cold-operator.cjs');

async function claim(dir,name,digest) {
  let file;
  try {file=await open(join(dir,name),'wx',0o600);}
  catch(e) {if(e.code==='EEXIST') return false;throw e;}
  try {await file.writeFile(digest+'\n');await file.sync();}
  finally {await file.close();}
  return true;
}
async function reserve(dir,tokenHash,limit,revisionHash,key) {
  const st=await lstat(dir);
  check(st.isDirectory() && await realpath(dir)===dir && (process.platform==='win32' ||
    (st.uid===process.getuid() && !(st.mode&0o077))),'unsafe_journal');
  // A crash or unconfirmed submission burns the reservation. Never unlink it.
  check(await claim(dir,`attempt-${tokenHash}-${revisionHash}`,key),'duplicate');
  for(let i=0;i<limit;i++) {
    if(await claim(dir,`slot-${tokenHash}-${i}`,key)) {
      check(await claim(dir,`revision-${revisionHash}`,key),'duplicate');
      if(process.platform!=='win32') {
        const parent=await open(dir,'r');
        try {await parent.sync();} finally {await parent.close();}
      }
      return;
    }
  }
  throw Error('quota_exhausted');
}

function createColdService(policy,driver) {
  const target=binding(policy),{tokenHash,expires,maxStartCents,maxStarts,journal}=policy;
  check(typeof tokenHash==='string' && /^[a-f0-9]{64}$/.test(tokenHash) && Number.isSafeInteger(expires) &&
    cents(maxStartCents) && Number.isSafeInteger(maxStarts) && maxStarts>0 && maxStarts<=100 &&
    typeof journal==='string' && isAbsolute(journal) && (process.platform!=='win32' || /^C:[\\/]/i.test(journal)) &&
    typeof driver?.inspect==='function' && typeof driver.start==='function','invalid_cold_policy');
  const dir=resolve(journal);
  async function inspect(signal) {
    const {instance,state,revision,operation=null,startCents}=await driver.inspect(target,signal);
    check(instance===target.instance && opaque(revision) && (operation===null || opaque(operation)) &&
      ['stopped','paused','starting','running'].includes(state),'bad_observation');
    const live={instance,state,revision,operation};
    if(['stopped','paused'].includes(state)) {
      check(cents(startCents),'missing_quote');live.startCents=startCents;
    }
    return live;
  }
  return async function handle(req,res) {
    const send=(status,value)=>{
      if(!res.destroyed) res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(value));
    };
    const disconnected=new AbortController();
    res.once('close',()=>disconnected.abort());
    const signal=AbortSignal.any([disconnected.signal,AbortSignal.timeout(29000)]);
    const valid=()=>{signal.throwIfAborted();check(Date.now()<expires,'expired');};
    try {
      const token=/^Bearer (orch_cold_[a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization)?.[1];
      if(!token || !timingSafeEqual(Buffer.from(sha(token)),Buffer.from(tokenHash)) || Date.now()>=expires) return send(403,{});
      if(req.method!=='POST' || !['/v1/cold/inspect','/v1/cold/start'].includes(req.url)) return send(404,{});
      const headers=new Headers({'content-type':req.headers['content-type']||''});
      const body=await readJson({headers,body:req});valid();
      if(req.url==='/v1/cold/inspect') {
        if(!equal(body,{target})) return send(400,{});
        const live=await inspect(signal);valid();return send(200,live);
      }
      const {state,revision,startCents}=body;
      const key=sha(JSON.stringify([target,state,revision]));
      if(!['paused','stopped'].includes(state) || !opaque(revision) || !cents(startCents) || startCents>maxStartCents ||
        req.headers['idempotency-key']!==key || !equal(body,{target,state,revision,startCents,key})) return send(400,{});
      const before=await inspect(signal);valid();
      check(before.state===state && before.revision===revision && before.startCents===startCents,'stale_plan');
      const generation=sha(JSON.stringify([target.provider,target.instance,revision]));
      await reserve(dir,tokenHash,maxStarts,generation,key);valid();
      // The driver MUST condition the vendor mutation on this generation and price.
      const {accepted,instance,operation}=await driver.start(target,{state,revision,startCents,idempotencyKey:key,signal});
      valid();check(accepted===true && instance===target.instance && opaque(operation) && operation!==before.operation,'unknown');
      return send(200,{accepted,instance,operation});
    } catch {return send(409,{});}
  };
}
module.exports={createColdService};
