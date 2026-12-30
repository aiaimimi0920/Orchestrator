import assert from 'node:assert/strict';
import test from 'node:test';
import {nativeLan,parseLan} from './loom-smoke-otter-lan.mjs';

const host='192.168.41.21',port=18766,target={host,port};
const origin=`https://${host}:${port}`,loomId='loom-'+'a'.repeat(64);
// Public-only, self-signed P-256 test leaf, IP SAN 192.168.41.21, 2020-2120.
const ca='MIIBKzCB0qADAgECAgEBMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCUxvb20gdGVzdDAgFw0yMDAxMDEw'+
  'MDAwMDBaGA8yMTIwMDEwMTAwMDAwMFowFDESMBAGA1UEAwwJTG9vbSB0ZXN0MFkwEwYHKoZIzj0CAQYI'+
  'KoZIzj0DAQcDQgAERQwSZyNNGa1Gg5JkY73mibDOTB5zeEMswV+cpM8csi13ocwjhzWFezIuVwVDwnJK'+
  'wgmRMBNPnKTFETRVFlTsA6MTMBEwDwYDVR0RBAgwBocEwKgpFTAKBggqhkjOPQQDAgNIADBFAiEA+Cyk'+
  'egqz8Dz1qCR1eBKUpfqA8bUeVvK8Wy+VbOlkXoUCIAukdtEVrQaEV0tVr/+XEDg6BgUJescb3IOvq65nOoBv';
const enable={enabled:true,...target},saved={enabled:false,host:'127.0.0.1',port:8766};

function fixture() {
  const loom={protocolVersion:'loom.connection.v1',loomId,approval:'manual',passwordRequired:false,
    endpoint:null,discoverable:false};
  return {
    origin:'http://127.0.0.1:51122',
    hub:{status:'connected',wsConnected:true,label:'studio-host-b',audience:'http://127.0.0.1:51001'},
    connections:{loom,requests:[]},view:{...saved,listening:false,endpoint:null,error:null},
    identity:{...loom,discoverable:true,endpoint:origin,certificate:ca},writes:[],reads:[],
    async call(path,opts) {
      if(opts) {
        assert.equal(path,'/v1/otter/connections/lan');
        assert.equal(opts.method,'PUT');
        const {body}=opts;
        this.writes.push(body);
        this.view={...body,listening:body.enabled,endpoint:body.enabled?`https://${body.host}:${body.port}`:null,error:null};
        return this.onWrite?.(body)??{status:200,json:this.view};
      }
      this.reads.push(path);
      switch(path) {
        case '/v1/orch-uplink/status':return {status:200,json:this.hub};
        case '/v1/otter/connections':return {status:200,json:this.connections};
        case '/v1/otter/connections/lan':return {status:200,json:this.view};
        case '/v1/otter/identity':return {status:200,json:this.identity};
        default:assert.fail('unexpected management request');
      }
    },
  };
}

test('LAN CLI accepts only explicit canonical RFC1918 IPv4 and decimal unprivileged ports',()=>{
  for(const ip of ['10.0.0.1','172.16.0.1','172.31.254.10',host]) {
    for(const n of [1024,8766,65535]) assert.deepEqual(parseLan(ip,String(n)),{host:ip,port:n});
  }
  for(const ip of [undefined,null,123,'','localhost','0.0.0.0','127.0.0.1','100.64.2.1','172.15.1.1',
    '172.32.0.2','192.169.2.1','169.254.1.3','8.8.8.8','10.1','10.0.0.256','10.0.0.01',host+'\n',
    `https://${host}`,host+':8766',`::ffff:${host}`]) assert.throws(()=>parseLan(ip,'8766'));
  for(const p of [undefined,null,8766,'','8766\n',' 8766','08766','+8766','1e4','0x2000','8766.0','1023','65536']) {
    assert.throws(()=>parseLan(host,p));
  }
});

test('native LAN returns only pinned public fields and restores original address once with a fresh readback',async()=>{
  for(const old of ['127.0.0.1','100.127.0.1','192.168.77.2']) {
    const d=fixture();d.view.host=old;
    const {close,...publicFields}=await nativeLan(d,target);
    assert.deepEqual(publicFields,{ca,origin,loomId,validFrom:Date.UTC(2020,0,1)});
    assert.deepEqual(d.writes,[enable]);
    const reads=d.reads.length;
    await Promise.all([close(),close()]);await close();
    assert.deepEqual(d.writes,[enable,{...saved,host:old}]);
    assert.deepEqual(d.reads.slice(reads),['/v1/otter/connections/lan']);
    assert.equal(d.view.listening,false);
  }
});

test('no mutation on invalid inputs, non-fixture management, preexisting listener or unsafe policy',async()=>{
  for(const input of [{host,port:'8766'},{host:'127.0.0.1',port},{host,port:1023},{host,port:65536}]) {
    const d=fixture();await assert.rejects(nativeLan(d,input));assert.deepEqual(d.reads,[]);
  }
  for(const mutate of [d=>d.origin='http://192.168.1.1:8765',d=>d.hub.audience='https://example.org',
    d=>d.hub.label='studio-host-a',d=>d.hub.wsConnected=false,d=>d.view.enabled=true,d=>d.view.listening=true,
    d=>d.view.endpoint=origin,d=>d.view.error='bind failed',d=>d.view.port=0,d=>d.view.host='0.0.0.0',
    d=>d.connections.loom.approval='lan',d=>d.connections.loom.passwordRequired=true,
    d=>d.connections.loom.loomId='loom-invalid',d=>d.connections.requests.push({phase:'pending'})]) {
    const d=fixture();mutate(d);await assert.rejects(nativeLan(d,target));assert.deepEqual(d.writes,[]);
  }
});

test('late endpoint, identity, policy or leaf failures all roll back the listener',async()=>{
  const damaged=Buffer.from(ca,'base64');damaged[damaged.length-1]^=1;
  for(const update of [{endpoint:origin+'/'},{discoverable:false},{protocolVersion:'v2'},
    {loomId:'loom-'+'b'.repeat(64)},{approval:'authenticated'},{passwordRequired:true},
    ...[null,'AAAA',ca+'\n',ca+'AAAA',damaged.toString('base64'),'a'.repeat(8193)].map(certificate=>({certificate}))]) {
    const d=fixture();Object.assign(d.identity,update);
    await assert.rejects(nativeLan(d,target));assert.deepEqual(d.writes,[enable,saved]);
  }
  const d=fixture();d.identity.endpoint=`https://10.0.0.1:${port}`;
  await assert.rejects(nativeLan(d,{host:'10.0.0.1',port}),/invalid Loom LAN leaf/);
  assert.deepEqual(d.writes.at(-1),saved);
});

test('not-yet-valid or expired leaves fail closed',async t=>{
  const clock=t.mock.method(Date,'now',()=>Date.UTC(2019,0,1));
  for(const year of [2019,2120]) {
    clock.mock.mockImplementation(()=>Date.UTC(year,0,1));
    const d=fixture();await assert.rejects(nativeLan(d,target),/invalid Loom LAN leaf/);
    assert.deepEqual(d.writes,[enable,saved]);
  }
});

test('lost enable receipt, rejected update and wrong listener all cause restoration',async()=>{
  for(const fail of [()=>{throw Error('lost response');},()=>({status:400,json:{}}),
    ()=>({status:200,json:{...enable,listening:false,error:null,endpoint:origin}})]) {
    const d=fixture();d.onWrite=body=>body.enabled?fail():undefined;
    await assert.rejects(nativeLan(d,target));assert.deepEqual(d.writes,[enable,saved]);
    assert.equal(d.view.listening,false);
  }
});

test('a successful PUT alone cannot prove shutdown; retain setup and cleanup failures',async()=>{
  const d=fixture(),lan=await nativeLan(d,target);
  d.onWrite=()=>{
    const receipt=d.view;d.view={...receipt,listening:true};return {status:200,json:receipt};
  };
  await assert.rejects(lan.close(),/expected disabled Loom LAN settings/);
  const broken=fixture();broken.onWrite=()=>{throw Error('lost response');};
  await assert.rejects(nativeLan(broken,target),error=>error instanceof AggregateError && error.errors.length===2);
  assert.equal(broken.reads.at(-1),'/v1/otter/connections/lan');
});
