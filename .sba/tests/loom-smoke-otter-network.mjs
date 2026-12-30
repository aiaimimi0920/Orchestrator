// The native Device client requires HTTPS. Give it a private, independent CA
// and a loopback poll route. Only a physical peer needs Device enrollment.
import assert from 'node:assert/strict';
import {createHash,X509Certificate} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {request} from 'node:http';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {issue} from './loom-package-https.mjs';

const route='/v1/otter/orch-compute';
const block=384*1024;
const phases=['preparing','installing','connecting','connected','busy','updating','restored','failed'];

// Exact method/path pairs only. Approval stays on the PC1 administrator channel.
const enrollment=new Map([
  ['GET /v1/otter/identity',{op:'identity',device:false}],
  ['POST /v1/otter/connections/request',{op:'register',device:false}],
  ['POST /v1/device-sessions/challenges',{op:'challenge',device:false}],
  ['POST /v1/device-sessions',{op:'session',device:false}],
  ['GET /v1/otter/connection-info',{op:'connection-info',device:true}],
  ['POST /v1/otter/locale-report',{op:'locale',device:true}],
]);

export function deviceRoute(req,paired=false) {
  const selected=req.method==='POST' && req.url===route ? {op:'poll',device:true} :
    paired===true && enrollment.get(`${req.method} ${req.url}`);
  if(!selected || ['cookie','origin','proxy-authorization','x-loom-lan-ingress']
    .some(name=>req.headers[name]!==undefined)) return null;
  const {authorization,'x-loom-device-nonce':nonce}=req.headers;
  const authorized=selected.device ? /^Device [^\s,]+$/.test(authorization) && !!nonce &&
    req.headersDistinct.authorization?.length===1 && req.headersDistinct['x-loom-device-nonce']?.length===1
    : authorization===undefined && nonce===undefined;
  return authorized?{...selected}:null;
}

async function bounded(stream,limit) {
  const pieces=[];let total=0;
  for await(const piece of stream) {
    total+=piece.length;
    if(total>limit) throw Error('oversized Device message');
    pieces.push(piece);
  }
  return Buffer.concat(pieces,total);
}

export async function otterLan(home,daemonOrigin,paired=false) {
  assert.match(daemonOrigin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const trusted=issue(home,'otter-lan');
  const ca=new X509Certificate(readFileSync(trusted.ca)).raw.toString('base64');
  const chunks=[];
  const seen=new Set();
  function progress(slot,event) {
    const key=`Otter ${slot}: ${event}`;
    if(!seen.has(key)) {seen.add(key);console.log(key);}
  }
  let unexpected=false;
  const server=createServer(trusted.tls,async(req,res)=>{
    const selected=deviceRoute(req,paired);
    if(!selected) {
      unexpected=true;res.writeHead(403).end();return;
    }
    const {authorization,'x-loom-device-nonce':nonce}=req.headers;
    const {device,op}=selected,pollRoute=op==='poll';
    let slot=0;
    let bytes;
    try {
      bytes=await bounded(req,pollRoute?3*1024*1024:req.method==='GET'?0:8*1024);
      if(pollRoute) {
        const poll=JSON.parse(bytes);
        slot=poll.machine==='1'.repeat(64)?1:poll.machine==='2'.repeat(64)?2:0;
        progress(slot,phases.find(v=>v===poll.status)??'unknown state');
        if(poll.frame) {
          const frame=JSON.parse(poll.frame);
          if((frame.type==='authenticate' && frame.node_token!=='') || frame.delegated_mcp_token!=null) {
            throw Error('unexpected credential on LAN');
          }
        }
        // Keep only transfer coordinates. Do not retain headers, frames or session IDs.
        if(poll.offset!=null) chunks.push({device:poll.deviceId,digest:poll.sha256,offset:poll.offset});
      }
    } catch {
      progress(slot,`${op} HTTP 400`);unexpected=true;res.writeHead(400).end();return;
    }
    const headers={Connection:'close','Content-Type':'application/json','Content-Length':bytes.length};
    if(device) Object.assign(headers,{authorization,'x-loom-device-nonce':nonce});
    try {
      const reply=await new Promise((resolve,reject)=>{
        const upstream=request(daemonOrigin+req.url,{method:req.method,headers},resolve);
        upstream.once('error',reject);
        upstream.setTimeout(15000,()=>upstream.destroy());
        res.once('close',()=>upstream.destroy());
        upstream.end(bytes);
      });
      const status=reply.statusCode??502;
      if(status>=300) progress(slot,`${op} HTTP ${status}`);
      const body=await bounded(reply,pollRoute?2*1024*1024:16*1024);
      res.writeHead(status,{'Content-Type':'application/json','Content-Length':body.length,Connection:'close'}).end(body);
    } catch {
      progress(slot,`${op} HTTP 502`);
      if(res.headersSent) res.destroy();else res.writeHead(502).end();
    }
  });
  server.on('tlsClientError',error=>progress(0,error.code==='ECONNRESET'?'peer reset during TLS':'TLS failure'));
  await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
  return {
    origin:`https://127.0.0.1:${server.address().port}`,ca,
    validFrom:Date.parse(new X509Certificate(trusted.tls.cert).validFrom),
    verify(devices,digest,size,{interrupt=false,cached=false}={}) {
      assert.equal(unexpected,false,'unexpected Otter LAN request');
      const offsets=cached?[]:Array.from({length:Math.ceil(size/block)},(_,i)=>i*block);
      const expected=devices.map((d,i)=>{
        const records=chunks.filter(c=>c.device===d.deviceId && c.digest===digest);
        // Rust accepts the first block, interrupts the next response before
        // appending, then starts a new session with an empty staging file.
        const sequence=interrupt && i===0?[0,block,...offsets]:offsets;
        assert.deepEqual(records.map(c=>c.offset),sequence,`Otter ${i+1} LAN chunks`);
        return sequence.length;
      });
      assert.equal(chunks.length,expected.reduce((a,b)=>a+b,0),'unexpected LAN chunks');
      chunks.length=0;
    },
    close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}),
  };
}

// Each invocation of Loom's download engine owns a fresh staging directory.
// The independent publisher CLI check has no stage and is excluded by reset().
function activeStage(cache) {
  try {
    const stages=readdirSync(cache,{withFileTypes:true})
      .filter(d=>d.isDirectory() && /^[a-f0-9]{32}$/.test(d.name));
    return stages.length===1?stages[0].name:null;
  } catch {
    // Don't throw from the HTTP callback. A missing stage fails verification.
    return null;
  }
}

// libaria2 can split an open-ended GET and retry nonzero parts of one job.
// Reject a second job even if the requested byte ranges happen to be disjoint.
export function verifyTransfer(ranges,expected) {
  if(expected===0) return assert.equal(ranges.length,0,'unexpected executable refetch');
  const report=()=>ranges.map(r=>`${r.stage} ${r.request??'GET'} => ${r.status} ${r.range??'full'} (${r.size})`).join('; ');
  const stage=ranges[0]?.stage;
  assert.ok(stage && ranges.every(r=>r.stage===stage),'expected a single Loom download stage: '+report());
  const spans=ranges.map(({status,range,request,size})=>{
    if(status===200) {
      assert.ok(request==null && range==null && size===expected,'invalid full response: '+report());
      return {start:0,end:size};
    }
    const match=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    assert.ok(status===206 && match,'invalid partial response: '+report());
    const [,start,last,total]=match.map(Number);
    assert.ok((request===`bytes=${start}-${last}` || (request===`bytes=${start}-` && last===expected-1)) &&
      total===expected && last<expected && size>0 && last+1-start===size,'invalid range: '+report());
    return {start,end:last+1};
  });
  assert.equal(spans.filter(s=>s.start===0).length,1,'expected exactly one initial GET: '+report());
  let covered=0;
  for(const {start,end} of spans.sort((a,b)=>a.start-b.start)) {
    assert.ok(start<=covered,'missing publisher range: '+report());
    covered=Math.max(covered,end);
  }
  assert.equal(covered,expected,'incomplete publisher transfer: '+report());
}

export function observeDownloads(packages,cache) {
  const original=packages.serve;
  const ranges=[];
  packages.serve=function(req,res) {
    const result=original.call(this,req,res);
    if(req.method==='GET' && req.url.endsWith('.bin')) {
      ranges.push({url:req.url,stage:activeStage(cache),request:req.headers.range,status:res.statusCode,
        range:res.getHeader('Content-Range'),size:Number(res.getHeader('Content-Length'))});
    }
    return result;
  };
  return {
    reset(){ranges.length=0;},
    verify(digest,expected,otterPairs=2,localPairs=1) {
      for(const r of ranges) assert.equal(r.url,`/orch-packages/${digest}.bin`);
      verifyTransfer(ranges,expected);
      assert.equal(packages.unexpected,0);
      assert.equal(packages.pairs,localPairs);assert.equal(packages.otterPairs,otterPairs);
      ranges.length=0;
    },
  };
}

export function verifyCaches(cache,devices,digest,version) {
  let size;
  for(const dir of [cache,...devices.map(d=>d.cache)]) {
    const bytes=readFileSync(join(dir,digest+'.exe'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),digest);
    assert.ok(bytes.length>block,'fixture must exercise multiple package chunks');
    size=bytes.length;
    if(dir!==cache) {
      const {floor,good}=JSON.parse(readFileSync(join(dir,'installed.json')));
      for(const m of [floor,good]) {assert.equal(m.version,version);assert.equal(m.sha256,digest);}
    }
  }
  return size;
}
