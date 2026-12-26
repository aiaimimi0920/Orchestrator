// Real staged Linux node, real Worker and synthetic accounts. No vendor credentials.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {randomBytes,createHash} from 'node:crypto';
import {readFileSync,cpSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import vm from 'node:vm';
import {localFixture,LocalUser} from './account-fixture.mjs';
import {recoveryTunnel} from './cloud-recovery-tunnel.mjs';
import compute from '../../apps/web/src/compute-plan.cjs';
import {cliBuild} from './cloud-compute-cli.mjs';

const port=4898,fixture=await localFixture(port,{cloudNode:true,rehearsal:true});
const {origin}=fixture,a=new LocalUser(origin),b=new LocalUser(origin),device=new LocalUser(origin);
const ui=vm.createContext({location:{origin}});
vm.runInContext(readFileSync(new URL('../../apps/web/src/builds.js',import.meta.url),'utf8'),ui);
async function api(user,path,body,status=200) {
  const r=await user.call(path,body?{method:'POST',body}:{});
  if(r.status!==status && r.status===400 && path.endsWith('/approve')) {
    const reason=(await r.text()).replace(/[^a-zA-Z0-9 .,:'_-]/g,' ').slice(0,240);
    if(!/orch_(node|cloud|mcp)_/i.test(reason)) console.error('Fixture approval rejected:',reason);
  }
  assert.equal(r.status,status,path+' returned '+r.status);
  if(status<400) return r.json();
}
const route='/v1/cloud-joins',owner=(body,status)=>api(a,route,body,status);
const inventory=()=>api(a,'/v1/builds');
async function until(label,probe) {
  const end=Date.now()+(tunnel?150000:60000);
  do {if(await probe()) return; await delay(300);} while(Date.now()<end);
  throw Error('Timed out waiting for '+label);
}
// Only forward this container's loopback port to the local Wrangler fixture.
const forward=`import select,socket,socketserver,ssl,sys
tls=sys.argv[1]=='proxy'
if tls:
 ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
 ctx.load_cert_chain('/tmp/fixture.crt','/tmp/fixture.key')
class Relay(socketserver.BaseRequestHandler):
 def handle(self):
  client=self.request
  if tls:
   req=client.makefile('rb')
   if req.readline(512).split()[:2]!=[b'CONNECT',b'127.0.0.1:${port}']: return
   while req.readline(4096) not in (b'',b'\\r\\n'): pass
   req.close()
   client.sendall(b'HTTP/1.1 200 Connection established\\r\\n\\r\\n')
   client=ctx.wrap_socket(client,server_side=True)
  with client,socket.create_connection(('host.docker.internal',${port})) as remote:
   while True:
    for s in ([client] if tls and client.pending() else select.select([client,remote],[],[])[0]):
     buf=s.recv(65536)
     if not buf: return
     (remote if s is client else client).sendall(buf)
server=socketserver.ThreadingTCPServer(('127.0.0.1',4887 if tls else ${port}),Relay)
print('ready',flush=True)
server.serve_forever()`;
// No listener at the target port: bootstrap, pairing and WSS must all use CONNECT.
const proxySetup=`umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fixture -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE -keyout /tmp/fixture.key -out /tmp/fixture.crt 2>/dev/null
export HTTPS_PROXY=http://127.0.0.1:4887 https_proxy=http://127.0.0.1:4887 NO_PROXY= no_proxy= SSL_CERT_FILE=/tmp/fixture.crt CURL_CA_BUNDLE=/tmp/fixture.crt`;
async function exercise(p,base,config,attempt='',publicOrigin='',whileOnline) {
  const {provider}=p,{node_id,assets}=config;
  const readOnlyHome=provider==='codex_cloud' && !publicOrigin;
  const endpoint=publicOrigin || (readOnlyHome?origin.replace('http:', 'https:'):origin);
  ui.location.origin=endpoint;
  const cmd=ui.cloudLaunchCommand(endpoint+base,node_id,assets,false,attempt);
  const reconnect=ui.cloudLaunchCommand(endpoint+base,node_id,assets,true);
  const name='orch-fixture-'+randomBytes(6).toString('hex');
  const cli=['run','--rm','--name',name,'-i','--cap-drop=ALL','--security-opt=no-new-privileges',
    ...(readOnlyHome?['--read-only','--tmpfs','/tmp:rw,exec,nosuid,nodev,mode=1777']:[]),
    '--env','ORCH_NODE_TOKEN=not-a-real-credential','rust:1.98.0-bookworm','bash','-se'];
  const child=spawn('docker',cli,{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const exit=once(child,'exit'); let output='',err='';
  child.stdout.on('data',b=>{output+=b;}); child.stderr.on('data',b=>{err+=b;});
  const live=()=>{if(child.exitCode!==null) throw Error(`launcher exited ${child.exitCode}: ${err.match(/Orch: [\w :;.-]+/)?.[0]||'startup failed'}`);};
  try {
    child.stdin.end(`${readOnlyHome?proxySetup:''}\npython3 -u -c "${forward}" ${readOnlyHome?'proxy':'direct'} > /tmp/relay-ready &\nfor i in {1..100}; do test -s /tmp/relay-ready && break; sleep .05; done\n${cmd}\nwhile ! test -f /tmp/resume; do sleep .2; done\n${reconnect}\n`);
    const code=attempt?/Orch recovery code: ([0-9]{8})/:/Orch device code: ([0-9]{8})/;
    await until('device confirmation',()=>{live();return code.test(output);});
    const pin=output.match(code)[1];
    const find=async()=>(await inventory()).cloud_nodes.find(n=>n.node_id===node_id);
    let approve;
    if(attempt) {
      assert.equal((await find()).status,'offline');
      const confirm={action:'confirm_recovery',node_id,pin,attempt};
      await api(b,'/v1/cloud-control',confirm,409);
      await api(device,base+'/v1/cloud-control',confirm,403);
      assert.ok((await api(a,'/v1/cloud-control',confirm)).approved);
    } else {
      assert.equal(await find(),undefined);
      approve={action:'approve',node_id,pin};
      await api(b,route,approve,410);
      await api(device,base+route,approve,400);
      await api(device,base+route,{action:'claim',node_id,secret:randomBytes(32).toString('base64url')},409);
      await owner({...approve,pin:pin==='00000000'?'00000001':'00000000'},409);
      assert.equal((await owner(approve)).approved,true);
    }
    await until('heartbeat',async()=>{live();return (await find())?.status==='ready';});
    if(!attempt) await owner(approve,410);
    assert.equal((await inventory()).cloud_nodes.filter(n=>n.node_id===node_id).length,1);
    await api(a,'/v1/cloud-control',{action:'recover',node_id},409);
    const cwd=`${readOnlyHome?'/tmp/orch-home-0':'/root'}/.orch/${node_id}/projects/build`;
    const control='/v1/cloud-control', act=(action,fields={})=>api(a,control,{action,node_id,...fields});
    const mode=async()=> (await act('status')).find(v=>v.id===node_id)?.mode;
    await until('managed launcher',async()=>{live();return await mode()==='active';});
    const session=(await act('status')).find(v=>v.id===node_id).session;
    const files=[['part.rs','pub fn run() {}'],['probe.rs','mod part; fn main(){part::run();}']]
      .map(([path,text])=>[path,Buffer.from(text).toString('base64')]);
    const digest=createHash('sha256').update(JSON.stringify(files)).digest('hex');
    await api(b,control,{action:'stage',node_id,session,digest,files},409);
    for(const expected of provider==='codex_cloud'&&!attempt?['ready','cached']:['ready']) {
      await act('stage',{session,digest,files});
      await until('source '+expected,async()=>{live();const {state}=await act('project_status',{session,digest});
        if(state==='pending') return false;assert.equal(state,expected);return true;});
    }
    if(!attempt && whileOnline) {await whileOnline();return;}
    await api(b,control,{action:'wake',node_id},409);
    await api(device,base+control,{action:'wake',node_id},403);
    await api(device,base+control,{action:'poll',node_id,mode:'active',token:'orch_node_'+'0'.repeat(48)},403);
    const task=await api(a,'/v1/tasks',{title:'isolated Rust',project_id:'build',pinned_node_id:node_id,requires_approval:false,
      required_tags:['orch:capacity:100:1:1:1'],payload:{kind:'build_test',command:'rustc',args:['orch-src-'+digest+'/probe.rs','-Cincremental=orch-inc-'+digest,'-o','probe-bin'],env:{}}},201);
    assert.equal(task.state,'awaiting_approval');
    const path='/v1/tasks/'+task.task_id;
    const ref={task:task.task_id};
    assert.ok((await act('collect',ref)).pending);
    assert.equal((await api(a,path+'/approve',{approved:true})).assigned_node_id,node_id);
    await until('Rust',async()=>{live();const t=await api(a,path);assert.notEqual(t.state,'failed');return t.state==='succeeded';});
    const binary=execFileSync('docker',['exec','-w',cwd,name,'cat','probe-bin'],{windowsHide:true,maxBuffer:16*1024*1024});
    let receipt;
    await until('output upload',async()=>{live();receipt=await act('read',ref);return !!receipt.hash;});
    assert.equal(receipt.hash,createHash('sha256').update(binary).digest('hex'));
    assert.ok(receipt.parts>1);
    const parts=[];
    for(let idx=0;idx<receipt.parts;idx++) parts.push(Buffer.from((await act('read',{...ref,idx})).data,'base64'));
    assert.ok(binary.equals(Buffer.concat(parts)));
    await api(b,control,{action:'read',node_id,...ref},409);
    if(attempt) {
      if(whileOnline) await whileOnline();
      assert.ok(!/orch_cloud_|orch_node_/.test(output+err));
      console.log('PASS',provider,publicOrigin?'public HTTPS/WSS':'local','fresh VM, original identity, approved rustc, verified output',receipt.size,receipt.hash);
      return;
    }
    assert.ok((await act('sleep')).accepted);
    await until('standby',async()=>{live();return await mode()==='standby' && (await find())?.status==='offline';});
    let queued;
    if(provider==='antigravity_remote') {
      const request=compute.planCompute({nodes:await api(a,'/v1/nodes'),cloud:(await inventory()).cloud_nodes,control:await act('status')},
        {project:'build',pin:node_id,wait:true},{title:'standby queue',command:'python3',args:['-c','assert sum(range(10)) == 45']});
      const t=await api(a,'/v1/tasks',request,201);
      queued='/v1/tasks/'+t.task_id;
      assert.equal(t.state,'awaiting_approval');
      assert.equal((await api(a,queued+'/approve',{approved:true})).state,'queued');
    }
    if(provider==='codex_cloud' && process.argv[2]) {
      const {browserProject}=await import('./cloud-project-chrome.mjs');
      const id=await browserProject(fixture,node_id,...process.argv.slice(2));
      const url='/v1/tasks/'+id;
      assert.equal((await api(a,url+'/approve',{approved:true})).assigned_node_id,node_id);
      await until('offline cargo',async()=>{live();const t=await api(a,url);assert.notEqual(t.state,'failed');return t.state==='succeeded';});
      console.log('PASS Chrome estimate, warm, multi-block UTF-8, incremental upload, approved offline Cargo path dependency');
    } else assert.ok((await act('warm')).accepted);
    await until('wake',async()=>{live();return await mode()==='active' && (await find())?.status==='ready';});
    if(queued) {
      await until('queued Python',async()=>{live();const t=await api(a,queued);assert.notEqual(t.state,'failed');
        return t.state==='succeeded' && t.assigned_node_id===node_id;});
      console.log('PASS planCompute, approved standby queue, Python after wake');
    }
    console.log('PASS',provider,'scoped sleep/wake + verified return',receipt.size,'bytes');
    if(provider==='codex_cloud') {
      execFileSync('docker',['exec',name,'python3','-c',`import os,signal,pathlib
pids=[int(p.parent.name) for p in pathlib.Path('/proc').glob('[0-9]*/exe') if os.readlink(p).endswith('/orch-node-${assets.node}')]
assert len(pids)==1
env=pathlib.Path('/proc',str(pids[0]),'environ').read_bytes().lower()
assert b'https_proxy=' not in env and b'ssl_cert_file=' not in env
os.kill(pids[0],signal.SIGINT)`],{windowsHide:true});
      await until('graceful disconnect',async()=>{live();return (await find())?.status==='offline';});
      execFileSync('docker',['exec',name,'touch','/tmp/resume'],{windowsHide:true});
      await until('saved state reconnect',async()=>{live();return (await find())?.status==='ready';});
      assert.equal(output.match(/Orch device code:/g)?.length,1);
      console.log('PASS CONNECT proxy, custom CA, read-only HOME and same-device reconnect without reauthorization');
    }
    assert.ok(!/orch_cloud_|orch_node_/.test(output+err));
    console.log('PASS',provider,'verified download, approval, authenticated heartbeat, rustc');
  } finally {
    if(child.exitCode===null) execFileSync('docker',['stop','-t','1',name],{stdio:'ignore',windowsHide:true});
    await exit;
  }
  await until('offline',async()=>(await inventory()).cloud_nodes.find(n=>n.node_id===node_id)?.status==='offline');
}
let tunnel;
try {
  const session=await a.login('A'); await b.login('B'); assert.ok(session.cloudLaunch);
  const base='/w/'+session.workspace;
  const {cloud_imports}=await inventory(); assert.equal(cloud_imports.length,3);
  // Keep these three returns in a fresh workspace, not in the six-return recovery
  // suite. The production queue must still reject a ninth retained artifact.
  if(process.argv[2]==='--compute') {
    const one=cloud_imports.find(p=>p.provider==='codex_cloud'),two=cloud_imports.find(p=>p.provider==='muse_vm');
    const start=({provider,key,environment})=>owner({action:'start',provider,key,environment});
    await exercise(one,base,await start(one),'','',async()=>{
      await cliBuild(a);
      await exercise(two,base,await start(two),'','',()=>cliBuild(a,true));
    });
  } else {
  const offline=[];
  for(const p of cloud_imports) {
    const {key,provider}=p,environment=provider==='antigravity_remote'?'fixture-project':p.environment;
    const start={action:'start',provider,key,environment};
    await api(device,base+route,start,400);
    const config=await owner(start);
    assert.deepEqual(config.assets,session.cloudLaunch);
    assert.equal('pairing_code' in config,false);
    if(provider==='codex_cloud') {
      const {node_id}=await owner(start);
      const claim={action:'claim',node_id,secret:randomBytes(32).toString('base64url')};
      const {pin}=await api(device,base+route,claim);
      const dir=await fixture.stop();
      cpSync(join(dir,'source'),join(dir,'reopen'),{recursive:true,errorOnExist:true,force:false});
      await fixture.start('reopen');
      await a.login('A'); await b.login('B');
      assert.ok((await api(device,base+route,claim)).pin===pin);
      await owner({action:'approve',node_id,pin});
      const race=await Promise.all([1,2].map(()=>device.call(base+route,{method:'POST',body:claim})));
      assert.deepEqual(race.map(r=>r.status).sort(),[200,410]);
      const cancel=await owner(start);
      await owner({action:'cancel',node_id:cancel.node_id});
      await api(device,base+route,{...claim,node_id:cancel.node_id},410);
      console.log('PASS Worker restart, single-use handoff race, cancellation');
    }
    for(const [name,hash] of [['orch-launch',config.assets.bootstrap],['orch-node',config.assets.node]]) {
      const res=await fetch(`${origin}/${name}-${hash}`,{redirect:'error'});
      assert.equal(res.status,200);
      assert.equal(createHash('sha256').update(new Uint8Array(await res.arrayBuffer())).digest('hex'),hash);
    }
    await exercise(p,base,config);
    offline.push({p,config});
  }
  if(process.env.ORCH_TEST_CLOUDFLARED) tunnel=await recoveryTunnel(process.env.ORCH_TEST_CLOUDFLARED,port,base,session.cloudLaunch);
  async function recover({p,config},whileOnline) {
    const {node_id}=config;
    await until('launcher expiry',async()=> (await api(a,'/v1/cloud-control',{action:'status'})).find(r=>r.id===node_id)?.mode==='offline');
    const {attempt}=await api(a,'/v1/cloud-control',{action:'recover',node_id});
    await exercise(p,base,config,attempt,tunnel?.origin,whileOnline);
  }
  if(process.argv[2] && !tunnel) {
    const [first,second]=offline.splice(0,2);
    await recover(first,()=>recover(second,async()=>{
      const {browserProject}=await import('./cloud-project-chrome.mjs');
      const tasks=await browserProject(fixture,first.config.node_id,process.argv[2],process.argv[3],true);
      assert.deepEqual(new Set(tasks.map(t=>t.req.pinned_node_id)),new Set([first.config.node_id,second.config.node_id]));
      assert.deepEqual(new Set(tasks.map(t=>t.req.payload.args.at(-1))),new Set(['demo','part']));
      assert.ok(tasks.every(t=>t.state==='awaiting_approval' && t.req.depends_on.length===0 && t.req.payload.args[0]==='test'));
      await Promise.all(tasks.map(async t=>{
        const path='/v1/tasks/'+t.task_id;
        assert.equal((await api(a,path+'/approve',{approved:true})).assigned_node_id,t.req.pinned_node_id);
        await until('parallel Cargo',async()=>{const task=await api(a,path);assert.notEqual(task.state,'failed');return task.state==='succeeded';});
      }));
      console.log('PASS Chrome parallel Cargo test --frozen on two distinct approved workers');
    }));
  }
  for(const item of offline) await recover(item);
  assert.equal((await inventory()).cloud_nodes.length,3);
  }
} finally {try {await tunnel?.close();} finally {await fixture.close();}}
