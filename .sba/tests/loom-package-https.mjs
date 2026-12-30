// Loopback-only package origin. No OS trust store, real publisher key or account credentials.
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {X509Certificate} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';

export function issue(home,name) {
  const git=execFileSync('git',['--exec-path'],{cwd:home,windowsHide:true,encoding:'utf8'}).trim();
  const bundled=resolve(git,'../../../usr/bin/openssl.exe');
  const openssl=(...args)=>execFileSync(existsSync(bundled)?bundled:'openssl.exe',args,{
    cwd:home,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:15000,
  });
  const cfg=name+'.cnf',ca=name+'-ca.pem',key=name+'-key.pem',cert=name+'.pem';
  writeFileSync(join(home,cfg),`[req]
prompt=no
distinguished_name=dn
[dn]
CN=orch-smoke-${name}
[root]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[server]
basicConstraints=critical,CA:FALSE
subjectAltName=IP:127.0.0.1
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
authorityKeyIdentifier=keyid
`);
  const req=['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-config',cfg];
  openssl(...req,'-x509','-extensions','root','-days','1','-keyout',name+'-ca.key','-out',ca);
  openssl(...req,'-subj','/CN=localhost','-keyout',key,'-out',name+'.csr');
  openssl('x509','-req','-in',name+'.csr','-CA',ca,'-CAkey',name+'-ca.key','-set_serial','2',
    '-days','1','-extfile',cfg,'-extensions','server','-out',cert);
  return {ca:join(home,ca),tls:{key:readFileSync(join(home,key)),cert:readFileSync(join(home,cert))}};
}

export async function startPackageOrigin(root,home,packages) {
  const trusted=issue(home,'trusted'),other=issue(home,'other');
  const server=createServer(trusted.tls,(req,res)=>{
    res.setHeader('Connection','close');
    if(!['GET','HEAD'].includes(req.method) || req.headers.authorization || req.headers.cookie ||
      !req.url.startsWith('/orch-packages/')) {
      packages.unexpected++;res.writeHead(403).end();return;
    }
    packages.serve(req,res);
  });
  await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
  const origin=`https://127.0.0.1:${server.address().port}`;
  packages.env.LOOM_ORCH_PACKAGE_ORIGIN=origin;
  packages.env.LOOM_TEST_ORCH_PACKAGE_CA_DER_BASE64=new X509Certificate(readFileSync(trusted.ca)).raw.toString('base64');
  packages.trust=valid=>server.setSecureContext(valid?trusted.tls:other.tls);
  // Run the public check CLI in its own process, not via an injected fetch adapter.
  packages.check=async(signed,expected)=>{
    const {stdout}=await promisify(execFile)(process.execPath,[join(root,'scripts/loom-publish.mjs'),
      'check',signed,'windows-x86_64',origin],{cwd:home,windowsHide:true,timeout:90000,env:{
      SystemRoot:process.env.SystemRoot,LOOM_ORCH_PACKAGE_KEY:packages.env.LOOM_ORCH_PACKAGE_KEY,
      NODE_EXTRA_CA_CERTS:trusted.ca,
    }});
    assert.equal(JSON.parse(stdout).sha256,expected);
    assert.equal(packages.unexpected,0);
  };
  return server;
}
