// Real Workerd/SQLite and real Linux rustc; stdin replaces only the vendor's
// secret-injecting HTTPS proxy. No account data or network inside the container.
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {cpSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {localFixture,LocalUser,root} from './account-fixture.mjs';

const python=`import sys, runpy, os, json, hashlib, subprocess, pathlib
os.umask(0o077)
probe=runpy.run_path('/src/remote-probe.py')
from unittest.mock import patch
import io, email.message
with patch('urllib.request.build_opener') as opener:
    os.environ['ORCH_REMOTE_PLACEHOLDER']='fixture-placeholder'
    response=io.BytesIO(b'{}')
    response.status=200
    response.geturl=lambda:'https://orch.yamiyu.com/w/'+('a'*64)+'/v1/remote-probe'
    response.headers=email.message.Message()
    response.headers['Content-Type']='application/json'
    opener.return_value.open.return_value=response
    assert probe['post']('a'*64,{'action':'claim'})=={}
    request=opener.return_value.open.call_args.args[0]
    assert request.get_header('User-agent')=='Orchestrator-Remote-Probe/1.0'
    assert request.get_header('X-orch-remote')=='fixture-placeholder'
    assert isinstance(opener.call_args.args[0],probe['NoRedirect'])
compiler=subprocess.check_output(['rustup','which','rustc'],text=True).strip()
pin=hashlib.sha256(pathlib.Path(compiler).read_bytes()).hexdigest()
probe['run'](['--check',compiler])
print(pin,flush=True)
def transmit(workspace,body):
    print(json.dumps(body),flush=True)
    return json.loads(input())
probe['run'].__globals__['post']=transmit
probe['run']([*json.loads(input()),compiler,pin])`;
const port=4897,fixture=await localFixture(port,{cloudNode:true,rehearsal:true});
const user=new LocalUser(fixture.origin);
const path='/v1/remote-probe',secret=randomBytes(32).toString('base64url');
const project=randomUUID(),id=randomBytes(16).toString('hex');
let child;
try {
  const {workspace}=await user.login('A');
  const owner=async(action,options={},status=200)=>{
    const r=await user.call(path,{method:'POST',body:{id,project,action,...options}});
    assert.equal(r.status,status,action);return r.json();
  };
  const machine=async(body,status=200,headers={'X-Orch-Remote':secret})=>{
    const r=await fetch(fixture.origin+'/w/'+workspace+path,{method:'POST',redirect:'error',
      headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    assert.equal(r.status,status,body.action);return r.json();
  };
  await owner('status',{},403);
  const script=readFileSync(join(root,'apps/orch-node/remote-probe.py'));
  const endpoint=fixture.origin+'/orch-probe-'+createHash('sha256').update(script).digest('hex');
  const asset=await fetch(endpoint,{headers:{'X-Orch-Remote':secret},redirect:'error'});
  assert.equal(asset.status,200);
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()),script);
  const proof=createHash('sha256').update(secret).digest('base64url');
  const reopen=async(from,to)=>{
    const dir=await fixture.stop();
    cpSync(join(dir,from),join(dir,to),{recursive:true,errorOnExist:true,force:false});
    await fixture.start(to);
    assert.equal((await user.login('A')).workspace,workspace);
  };
  await reopen('source','reopen');
  child=spawn('docker',['run','--rm','-i','--network','none','--security-opt=no-new-privileges',
    '--mount',`type=bind,source=${join(root,'apps','orch-node')},target=/src,readonly`,
    'rust:1.98.0-bookworm','sh','-ec',
    'chmod -R go-w /usr/local/rustup/toolchains; chmod go-w /usr/local/rustup; exec python3 -I -B -c "$1"','fixture',python],
    {windowsHide:true,stdio:['pipe','pipe','inherit'],timeout:100000});
  const exit=once(child,'exit');
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const read=async()=>{const line=await lines.next();assert.ok(!line.done,'Linux child closed');return line.value;};
  const write=v=>child.stdin.write(JSON.stringify(v)+'\n');
  const check=await read();
  const compiler=await read();assert.match(compiler,/^[a-f0-9]{64}$/);
  assert.equal(check,'Orch: candidate rustc SHA256 '+compiler+' no execution or network');
  const slot=Date.now()+1500;
  await owner('arm',{slot,compiler,proxyDigest:proof,approved:true});
  const plan={id,project,slot,compiler,action:'claim'};
  await machine(plan,403,{'X-Orch-Remote-Proof':proof});
  await machine(plan,403,{'X-Orch-Remote':randomBytes(32).toString('base64url')});
  await machine(plan,409);
  await delay(Math.max(0,slot-Date.now()+30));
  write([workspace,project,id,String(slot)]);
  const claim=JSON.parse(await read());assert.deepEqual(claim,plan);
  const grant=await machine(claim);
  await reopen('reopen','legacy');
  await machine(claim,409);
  write(grant);
  const result=JSON.parse(await read());
  assert.equal(result.action,'result');
  write(await machine(result));
  assert.match(await read(),/^Orch: temporary probe returned/);
  assert.equal((await exit)[0],0);
  await machine(result,403);
  const status=await owner('status');assert.ok(status.finished>=status.claimed && status.claimed>=slot);
  const saved=await owner('read');
  const data=Buffer.from(saved.artifact,'base64');
  assert.equal(saved.hash,createHash('sha256').update(data).digest('hex'));
  assert.ok(saved.artifact===result.artifact && data.includes('orch-cloud-probe:42:'+grant.agent));
  assert.deepEqual(await (await user.call('/v1/nodes')).json(),[]);
  console.log('PASS isolated Antigravity probe: DO restart, no replay, Linux rustc, offline ELF',data.length,saved.hash);
} finally {
  child?.stdin.end();
  await fixture.close();
}
