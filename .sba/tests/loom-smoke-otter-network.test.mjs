import assert from 'node:assert/strict';
import test from 'node:test';
import {deviceRoute} from './loom-smoke-otter-network.mjs';

const auth={authorization:'Device fixture','x-loom-device-nonce':'a'.repeat(32)};
const routes=[
  ['POST','/v1/otter/orch-compute','poll',true],
  ['GET','/v1/otter/identity','identity',false],
  ['POST','/v1/otter/connections/request','register',false],
  ['POST','/v1/device-sessions/challenges','challenge',false],
  ['POST','/v1/device-sessions','session',false],
  ['GET','/v1/otter/connection-info','connection-info',true],
  ['POST','/v1/otter/locale-report','locale',true],
];

function request(method,url,headers={}) {
  const headersDistinct=Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,[v]]));
  return {method,url,headers,headersDistinct};
}

test('only explicit pairing opens enrollment; compute polling works in both modes',()=>{
  for(const [method,url,op,device] of routes) {
    const req=request(method,url,device?auth:{});
    assert.deepEqual(deviceRoute(req,true),{op,device},op);
    const expected=op==='poll'?{op,device}:null;
    assert.deepEqual(deviceRoute(req),expected,op);
    for(const mode of [false,1,'true']) assert.deepEqual(deviceRoute(req,mode),expected,op);
  }
});

test('no method changes, path aliases, management, issuer or package routes',()=>{
  for(const [method,url,,device] of routes) {
    const headers=device?auth:{};
    assert.equal(deviceRoute(request(method==='GET'?'POST':'GET',url,headers),true),null);
    for(const suffix of ['/','?x=1','/../identity']) {
      assert.equal(deviceRoute(request(method,url+suffix,headers),true),null);
    }
  }
  for(const [method,url] of [
    ['GET','/v1/otter/connections'],['POST','/v1/otter/connections/decision'],
    ['POST','/v1/otter/connections/activate'],['POST','/v1/orch-uplink/otter-compute'],
    ['GET','/orch-packages/windows-x86_64.json'],['POST','/oauth/token'],
  ]) {
    for(const headers of [{},auth]) assert.equal(deviceRoute(request(method,url,headers),true),null,url);
  }
});

test('Device headers are required exactly once on authenticated routes and forbidden otherwise',()=>{
  for(const [method,url,op,device] of routes) {
    for(const headers of [device?{}:auth,{authorization:auth.authorization},
      {'x-loom-device-nonce':auth['x-loom-device-nonce']},{...auth,authorization:'Bearer fixture'}]) {
      assert.equal(deviceRoute(request(method,url,headers),true),null,op);
    }
    if(device) for(const key of Object.keys(auth)) {
      // Node can expose just the first Authorization value in headers.
      const req=request(method,url,auth);
      req.headersDistinct[key].push(auth[key]);
      assert.equal(deviceRoute(req,true),null,op);
    }
    for(const key of ['cookie','origin','proxy-authorization','x-loom-lan-ingress']) {
      const headers={...(device?auth:{}),[key]:'fixture'};
      assert.equal(deviceRoute(request(method,url,headers),true),null,op);
    }
  }
});
