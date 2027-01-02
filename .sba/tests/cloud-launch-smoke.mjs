// Real staged Linux node, real Worker and synthetic accounts. No vendor credentials.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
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
import sdk from '../../apps/orch-cli/compute/sdk.cjs';
import verify from '../../apps/orch-cli/compute/verify-cloud.cjs';
import login from '../../apps/orch-cli/compute/login.cjs';
import {restartFixture} from './cold-lifecycle.mjs';

const cold=process.argv[2]==='--cold-lifecycle';
const edge=process.argv[2]==='--edge-demand';
const docker=(...args)=>promisify(execFile)('docker',args,{windowsHide:true,encoding:'buffer',maxBuffer:16*1024*1024});
const port=4898,fixture=await localFixture(port,{cloudNode:true,rehearsal:true});
const {origin}=fixture,a=new LocalUser(origin),b=new LocalUser(origin),device=new LocalUser(origin);
const ui=vm.createContext({location:{origin}});
vm.runInContext(readFileSync(new URL('../../apps/web/src/builds.js',import.meta.url),'utf8'),ui);
async function api(user,path,body,status=200) {
  const send=()=>user.call(path,body?{method:'POST',body}:{});
  const r=await send().catch(async error=>{
    // A local keep-alive socket can close during docker exec. Retry only a
    // pure inventory/return read, never a claim, approval, upload or submission.
    const read=(!body && path==='/v1/builds') || (path==='/v1/cloud-control' && body?.action==='read');
    if(!read || error.cause?.code!=='ECONNRESET') throw error;
    console.warn('Fixture read: ECONNRESET, retrying once');
    return send();
  });
  if(r.status!==status && r.status===400 && path.endsWith('/approve')) {
    const reason=(await r.text()).replace(/[^a-zA-Z0-9 .,:'_-]/g,' ').slice(0,240);
    if(!/orch_(node|cloud|mcp)_/i.test(reason)) console.error('Fixture approval rejected:',reason);
  }
  assert.equal(r.status,status,path+' returned '+r.status);
  if(status<400) return r.json();
}
const route='/v1/cloud-joins',owner=(body,status)=>api(a,route,body,status);
const inventory=()=>api(a,'/v1/builds');
async function until(label,probe,budget=tunnel?150000:60000) {
  const end=Date.now()+budget;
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
socketserver.ThreadingTCPServer.allow_reuse_address=True
server=socketserver.ThreadingTCPServer(('127.0.0.1',4887 if tls else ${port}),Relay)
print('ready',flush=True)
server.serve_forever()`;
// No listener at the target port: bootstrap, pairing and WSS must all use CONNECT.
const proxySetup=`umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fixture -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE -keyout /tmp/fixture.key -out /tmp/fixture.crt 2>/dev/null
export HTTPS_PROXY=http://127.0.0.1:4887 https_proxy=http://127.0.0.1:4887 NO_PROXY= no_proxy= SSL_CERT_FILE=/tmp/fixture.crt CURL_CA_BUNDLE=/tmp/fixture.crt`;
async function exercise(p,base,config,attempt='',publicOrigin='',whileOnline) {
  const {provider}=p,{node_id,assets}=config;
  const readOnlyHome=edge || (provider==='codex_cloud' && !publicOrigin && !cold);
  const endpoint=publicOrigin || (readOnlyHome?origin.replace('http:', 'https:'):origin);
  ui.location.origin=endpoint;
  const cmd=ui.cloudLaunchCommand(endpoint+base,node_id,assets,false,attempt);
  const reconnect=ui.cloudLaunchCommand(endpoint+base,node_id,assets,true);
  const name='orch-fixture-'+randomBytes(6).toString('hex');
  const boot=`echo 'Orch stage: fixture shell'\n${readOnlyHome?proxySetup:''}\n: > /tmp/relay-ready\npython3 -u -c "${forward}" ${readOnlyHome?'proxy':'direct'} > /tmp/relay-ready &\nfor i in {1..100}; do test -s /tmp/relay-ready && break; sleep .05; done\ntest -s /tmp/relay-ready\n`;
  const cli=['run',...cold?[]:['--rm'],'--name',name,'-i','--cap-drop=ALL','--security-opt=no-new-privileges',
    ...(readOnlyHome?['--read-only','--tmpfs','/tmp:rw,exec,nosuid,nodev,mode=1777']:[]),
    '--env','ORCH_NODE_TOKEN=not-a-real-credential','rust:1.98.0-bookworm','bash',
    ...cold?['-ec',boot+`if test -e /tmp/paired; then\n${reconnect}\nelse\ntouch /tmp/paired\n${cmd}\nfi`]:['-se']];
  const started=Date.now();
  const child=spawn('docker',cli,{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const exit=once(child,'exit'); let output='',err='',containerId;
  // Emit only fixed markers, never the provider URL, code, tokens or raw child output.
  const stages=new Set(['fixture shell','verifying node','requesting device code','requesting recovery','starting node']);
  child.stdout.on('data',b=>{
    output+=b;
    for(const stage of stages) if(output.includes('Orch stage: '+stage+'\n')) {
      console.log('STAGE',provider,stage,Date.now()-started,'ms');
      stages.delete(stage);
    }
  }); child.stderr.on('data',b=>{err+=b;});
  const live=()=>{if(child.exitCode!==null) throw Error(`launcher exited ${child.exitCode}: ${err.match(/Orch: [\w :;.-]+/)?.[0]||'startup failed'}`);};
  try {
    const scripts=edge?['cloud-launch.py','cloud-resident.py','cloud-relay.py','cloud-edge.py'].map(file=>
      `echo '${readFileSync(new URL('../../apps/orch-node/'+file,import.meta.url)).toString('base64')}' | base64 -d > /tmp/${file}\n`).join(''):'';
    child.stdin.end(edge?boot+scripts+cmd.replace('python3 -I', 'echo "$BASHPID" > /tmp/launch.pid; exec python3 -I')+
      ' || test $? = 143\nwhile true; do sleep 60; done\n':cold?'':boot+`${cmd}\nwhile ! test -f /tmp/resume; do sleep .2; done\n${reconnect}\n`);
    const code=attempt?/Orch recovery code: ([0-9]{8})/:/Orch device code: ([0-9]{8})/;
    // A cold container and a checksum-verified download (90 s in install)
    // have their own deadlines; the claim has not even started at this point.
    await until('Docker fixture shell',()=>{live();return !stages.has('fixture shell');},120000);
    if(cold) {
      const {stdout}=await docker('container','inspect','--format','{{.Id}}',name);
      const id=stdout.toString().trim();assert.match(id,/^[a-f0-9]{64}$/);containerId=id;
    }
    await until('launcher bootstrap',()=>{live();return !stages.has('verifying node');});
    const claimStage=attempt?'requesting recovery':'requesting device code';
    await until('verified node download',()=>{live();return !stages.has(claimStage);},tunnel?150000:90000);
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
    let session=(await act('status')).find(v=>v.id===node_id).session;
    const transport={origin,workspace:a.account.workspace,request:(path,body)=>api(a,path,body)};
    async function issueGrant(pin) {
      let offer;
      const exchange=login.login(origin,({code})=>{
        offer=api(a,'/auth/compute/authorize',{scope:'compute',code,direct:false,remember_secs:0});
      },AbortSignal.timeout(30000),pin);
      const [auth]=await Promise.all([exchange,offer]);
      return auth;
    }
    if(cold) {
      const auth=await issueGrant(node_id);
      const hash=await restartFixture({docker,containerId,transport,provider,node_id,until,mode,auth,dir:fixture.dir});
      const fresh=(await act('status')).find(v=>v.id===node_id).session;
      assert.ok(fresh && fresh!==session,'expected a new managed launcher after container restart');
      assert.equal(hash,createHash('sha256').update(fresh).digest('hex'));
      session=fresh;
    }
    const client=sdk.createClient(transport);
    const groups=await client.cloudStatus();
    const deviceStatus=groups.find(g=>g.provider===provider).devices.find(d=>d.node_id===node_id);
    assert.equal(deviceStatus?.rustProbeReady,true);
    assert.equal(JSON.stringify(groups).includes(session),false);
    if(edge) {
      const {edgeSmoke}=await import('./edge-demand-smoke.mjs');
      const {cloudBusiness}=await import('../../apps/orch-compute/cloud-build.mjs');
      const grant=await issueGrant();
      // Map the backend's trusted HTTPS origin to this test's local HTTP Worker only.
      const business=cloudBusiness({...grant,origin:endpoint},(url,init)=>{
        assert.ok(url.startsWith(endpoint+'/auth/compute/'));
        return fetch(origin+url.slice(endpoint.length),init);
      });
      await edgeSmoke({docker,name,provider,endpoint,assets,node_id,workspace:a.account.workspace,until,act,mode,
        async openTrial(plan){
          const proof=randomBytes(32).toString('base64url'),until=Date.now()+300000;
          const code=until+'.'+createHash('sha256').update(`orch-cli:86400:${origin}:${until}:${proof}`).digest('base64url');
          await api(a,'/auth/compute/authorize',{scope:'compute',code:'renew.86400.'+code,direct:false,remember_secs:86400});
          const response=await fetch(origin+'/auth/compute/cloud-trials',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({...plan,proof,until})});
          assert.equal(response.status,200);assert.equal((await response.json()).code,code);
          return code;
        },
        dir:fixture.dir,business,transport:await sdk.connect(grant),other:await sdk.connect(await issueGrant()),
        async restart(){
          const dir=await fixture.stop();
          cpSync(join(dir,'source'),join(dir,'reopen'),{recursive:true,errorOnExist:true,force:false});
          await fixture.start('reopen');
        }});
      return;
    }
    if(cold || process.argv[2]==='--lifecycle') {
      const plain=await sdk.connect(await issueGrant());
      await assert.rejects(plain.request(control,{action:'sleep',node_id,session}),/403/);
      const scoped=await sdk.connect(await issueGrant(node_id));
      const actions=[];
      const instrumented={...scoped,async request(path,body){
        if(['warm','sleep','submit','collect','stage'].includes(body?.action)) actions.push(body.action);
        if(path.endsWith('/approve')) actions.push('approve');
        const response=await scoped.request(path,body);
        if(body?.action==='submit') {
          assert.equal(response.task.state,'awaiting_approval');
          await assert.rejects(scoped.request(control,{action:'sleep',node_id,session}),/409/);
        }
        return response;
      }};
      const cli=sdk.createClient(instrumented);
      assert.equal(scoped.lifecycle,node_id);
      await assert.rejects(scoped.request(control,{action:'wake',node_id,session}),/403/);
      await assert.rejects(scoped.request(control,{action:'warm',node_id:node_id+'-other',session}),/403/);
      await assert.rejects(scoped.request(control,{action:'sleep',node_id,session:'0'.repeat(32)}),/409/);
      assert.equal((await cli.power('sleep',node_id)).state,'standby');
      assert.ok(!(await plain.request(control,{action:'status'})).some(r=>r.standbySession));
      const options={pin:node_id,lifecycle:true,rustc:provider==='muse_vm'};
      const plan=await verify.verifyCloud(instrumented,options);
      assert.deepEqual(actions,['sleep']);
      assert.equal(await mode(),'standby');
      assert.ok(!JSON.stringify(plan).includes(session));
      const result=await verify.verifyCloud(instrumented,{...options,approval:plan.approval,out:join(fixture.dir,'lifecycle')});
      assert.deepEqual(actions,['sleep','warm','stage','submit','collect','approve','sleep']);
      assert.equal(result.digest,plan.digest);
      assert.equal(result.pin,node_id);
      assert.equal(result.lifecycle.refetchedInStandby,true);
      assert.equal(result.lifecycle.launcherHash,createHash('sha256').update(session).digest('hex'));
      assert.ok(result.beats[1]>result.beats[0]);
      assert.ok(!JSON.stringify(result).includes(session));
      assert.deepEqual(JSON.parse(readFileSync(join(result.folder,'verified.json'))),result);
      assert.equal((await find()).status,'offline');
      const key=plan.approval.split('.')[0];
      assert.equal(result.output,options.rustc?`build-${key}`:`orch-out-${key}/release/orch-cloud-probe`);
      const {stdout}=await docker('exec','-w',cwd,name,'cat',result.output);
      assert.ok(stdout.equals(readFileSync(join(result.folder,result.id+'.bin'))));
      assert.equal(await mode(),'standby');
      console.log('PASS',provider,plan.task.payload.command,'standby, warm, heartbeats, one start, sleep, offline refetch, original ELF',result.bytes,result.sha256);
      return;
    }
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
    const {stdout:binary}=await docker('exec','-w',cwd,name,'cat','probe-bin');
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
    if(process.argv[2]==='--verify-cloud') {
      let authorize;
      const grant=login.login(origin,({code})=>{
        authorize=api(a,'/auth/compute/authorize',{scope:'compute',code,direct:false,remember_secs:0});
      },AbortSignal.timeout(30000));
      const [auth]=await Promise.all([grant,authorize]);
      const scoped=await sdk.connect(auth);
      assert.equal(scoped.direct,false);
      const plan=await verify.verifyCloud(scoped,{pin:node_id});
      const result=await verify.verifyCloud(scoped,{pin:node_id,approval:plan.approval,out:join(fixture.dir,'verified')});
      assert.equal(result.digest,plan.digest);
      const {stdout}=await docker('exec','-w',cwd,name,'cat',`orch-out-${plan.approval.split('.')[0]}/release/orch-cloud-probe`);
      assert.ok(stdout.equals(readFileSync(join(result.folder,result.id+'.bin'))));
      console.log('PASS',provider,'local post-wake heartbeat, pinned Cargo, original ELF and read-only refetch',result.bytes,result.sha256);
    }
    console.log('PASS',provider,'scoped sleep/wake + verified return',receipt.size,'bytes');
    if(provider==='codex_cloud') {
      await docker('exec',name,'python3','-c',`import os,signal,pathlib
pids=[int(p.parent.name) for p in pathlib.Path('/proc').glob('[0-9]*/exe') if os.readlink(p).endswith('/orch-node-${assets.node}')]
assert len(pids)==1
env=pathlib.Path('/proc',str(pids[0]),'environ').read_bytes().lower()
assert b'https_proxy=' not in env and b'ssl_cert_file=' not in env
os.kill(pids[0],signal.SIGINT)`);
      await until('graceful disconnect',async()=>{live();return (await find())?.status==='offline';});
      await docker('exec',name,'touch','/tmp/resume');
      await until('saved state reconnect',async()=>{live();return (await find())?.status==='ready';});
      assert.equal(output.match(/Orch device code:/g)?.length,1);
      console.log('PASS CONNECT proxy, custom CA, read-only HOME and same-device reconnect without reauthorization');
    }
    assert.ok(!/orch_cloud_|orch_node_/.test(output+err));
    console.log('PASS',provider,'verified download, approval, authenticated heartbeat, rustc');
  } finally {
    if(cold && containerId) await docker('rm','-f',containerId);
    else if(child.exitCode===null) await docker('stop','-t','1',name);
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
  if(edge || cold || process.argv[2]==='--lifecycle') {
    for(const p of cloud_imports) {
      if(edge && process.argv[3] && process.argv[3]!==p.provider) continue;
      const environment=p.provider==='antigravity_remote'?'fixture-project':p.environment;
      await exercise(p,base,await owner({action:'start',provider:p.provider,key:p.key,environment}));
    }
  } else if(process.argv[2]==='--verify-cloud') {
    const p=cloud_imports.find(p=>p.provider==='antigravity_remote');
    const config=await owner({action:'start',provider:p.provider,key:p.key,environment:'fixture-project'});
    await exercise(p,base,config);
  } else if(process.argv[2]==='--compute') {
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
