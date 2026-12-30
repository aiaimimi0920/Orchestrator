// Opt-in only. All reads and mutations use the isolated daemon's authenticated
// loopback client. The peer receives only the public Device identity and leaf.
import assert from 'node:assert/strict';
import {X509Certificate} from 'node:crypto';
import {get} from 'node:https';
import {isIPv4} from 'node:net';

const settings='/v1/otter/connections/lan';
const validPort=port=>Number.isInteger(port) && port>=1024 && port<=65535;
const ipv4=host=>typeof host==='string' && isIPv4(host);
const privateHost=host=>ipv4(host) && /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(host);

function validate(host,port) {
  assert.ok(privateHost(host) && validPort(port),'expected a private IPv4 address and port 1024-65535');
  return {host,port};
}

export function parseLan(host,portString) {
  assert.ok(typeof portString==='string' && /^[1-9]\d{3,4}$/.test(portString),'explicit decimal LAN port required');
  return validate(host,Number(portString));
}

function loopback(origin) {
  const match=typeof origin==='string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(origin);
  return !!match && validPort(Number(match[1]));
}

function checkView(view,{host,port},endpoint) {
  assert.ok(view.enabled===(endpoint!==null) && view.listening===view.enabled && view.error===null &&
    view.host===host && view.port===port && view.endpoint===endpoint,
  endpoint===null?'expected disabled Loom LAN settings':'wrong Loom LAN listener');
}

function checkIdentity(info,endpoint) {
  assert.ok(info?.protocolVersion==='loom.connection.v1' && info.approval==='manual' && info.passwordRequired===false &&
    info.endpoint===endpoint && info.discoverable===(endpoint!==null) &&
    typeof info.loomId==='string' && /^loom-[a-f0-9]{64}$/.test(info.loomId),'unexpected Loom Device identity or policy');
}

function checkLeaf(ca,host) {
  assert.ok(typeof ca==='string' && ca.length>0 && ca.length<=8192,'missing or oversized Loom certificate');
  const cert=new X509Certificate(Buffer.from(ca,'base64'));
  const validFrom=Date.parse(cert.validFrom),now=Date.now();
  // Matching raw DER also rejects trailing bytes, PEM and noncanonical Base64.
  assert.ok(cert.raw.toString('base64')===ca && !cert.ca && cert.checkIP(host)===host &&
    cert.issuer===cert.subject && cert.verify(cert.publicKey) && validFrom<=now && now<Date.parse(cert.validTo),
  'invalid Loom LAN leaf');
  return validFrom;
}

// Use the real IP socket as well as the authenticated management readback. This
// distinguishes a bad listener/leaf from a failure to reach it from another PC.
export async function probeNativeLan({origin,ca,loomId}) {
  const cert=new X509Certificate(Buffer.from(ca,'base64'));
  async function read(path) {
    const response=await new Promise((resolve,reject)=>{
      get(origin+path,{agent:false,ca:cert.toString(),rejectUnauthorized:true,minVersion:'TLSv1.3',
        signal:AbortSignal.timeout(6000)},resolve).once('error',reject);
    });
    try {
      assert.ok(response.socket.getPeerCertificate().raw?.equals(cert.raw),'unexpected Device TLS leaf');
      let body='';
      for await(const chunk of response) {
        body+=chunk.toString('latin1');
        assert.ok(body.length<=16384,'oversized Device response');
      }
      return {status:response.statusCode,body:Buffer.from(body,'latin1').toString('utf8')};
    } finally {response.destroy();}
  }
  const identity=await read('/v1/otter/identity');
  assert.equal(identity.status,200,'Device identity not available over LAN');
  const info=JSON.parse(identity.body);
  checkIdentity(info,origin);
  assert.ok(info.loomId===loomId && info.certificate===ca,'unexpected LAN Device identity');
  const denied=await read(settings);
  assert.ok(denied.status===400 && denied.body==='{"error":{"code":"lan_request_rejected"}}',
    'Loom LAN management route not rejected');
}

export async function nativeLan(daemon,{host,port}) {
  const target=validate(host,port),origin=`https://${host}:${port}`;
  assert.ok(loopback(daemon.origin),'expected loopback Loom management');
  async function call(path,body) {
    const {status,json}=body===undefined?await daemon.call(path):await daemon.call(path,{method:'PUT',body});
    assert.ok(status===200 && json && typeof json==='object',`Loom LAN ${path}: ${status}`);
    return json;
  }
  // HTTP loopback audiences are gated on Loom's test issuer. A local admin
  // origin alone would not distinguish the fixture from an installed daemon.
  const hub=await call('/v1/orch-uplink/status');
  assert.ok(hub.status==='connected' && hub.wsConnected===true && loopback(hub.audience) &&
    ['studio-host-b','Studio Loom B'].includes(hub.label),'expected the isolated Loom B uplink');
  const before=await call(settings);
  checkView(before,before,null);
  // Loom can suggest loopback or a shared-address interface when disabled.
  // These are allowed for restoration only, never for the active Otter peer.
  assert.ok(validPort(before.port) && ipv4(before.host) && (privateHost(before.host) ||
    /^(?:127\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(before.host)),'invalid saved LAN address');
  const saved={enabled:false,host:before.host,port:before.port};
  const {loom,requests}=await call('/v1/otter/connections');
  checkIdentity(loom,null);
  const {loomId}=loom;
  assert.ok(Array.isArray(requests) && !requests.length,'unexpected pending Device request');

  async function restore() {
    // A lost PUT receipt does not justify skipping the independent readback.
    let failure;
    try {checkView(await call(settings,saved),saved,null);} catch(error) {failure=error;}
    try {checkView(await call(settings),saved,null);} catch(error) {
      if(failure) throw new AggregateError([failure,error],'Loom LAN shutdown unconfirmed');
      throw error;
    }
    if(failure) throw failure;
  }
  let closing;
  const close=()=>closing??=restore();
  try {
    checkView(await call(settings,{enabled:true,...target}),target,origin);
    const identity=await call('/v1/otter/identity');
    checkIdentity(identity,origin);
    assert.ok(identity.loomId===loomId,'Loom Device identity changed');
    const ca=identity.certificate,validFrom=checkLeaf(ca,host);
    checkView(await call(settings),target,origin);
    return {origin,ca,validFrom,loomId,close};
  } catch(error) {
    try {await close();} catch(cleanup) {
      throw new AggregateError([error,cleanup],'Loom LAN setup and restoration failed');
    }
    throw error;
  }
}
