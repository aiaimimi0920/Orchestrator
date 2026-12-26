import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,mkdtempSync,openSync,writeSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';

export async function cliBuild(a,parallel=false) {
  assert.match(a.origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const dir=mkdtempSync(join(tmpdir(),'orch-sdk-')),out=join(dir,'out');
  const names=parallel?['first','second']:['first'];
  let bytes=0;
  const write=(path,content)=>{writeFileSync(join(dir,path),content);bytes+=Buffer.byteLength(content);};
  write('Cargo.toml',`[workspace]\nmembers=${JSON.stringify(names)}\nresolver="2"\n`);
  write('Cargo.lock','version = 4\n'+names.map(name=>`[[package]]\nname="${name}"\nversion="0.1.0"\n`).join(''));
  for(const name of names) {
    mkdirSync(join(dir,name,'src'),{recursive:true});
    write(name+'/Cargo.toml',`[package]\nname="${name}"\nversion="0.1.0"\nedition="2021"\n`);
    write(name+'/src/main.rs',`fn main(){println!("${name}");}`);
  }
  if(!parallel) {
    const padding=Buffer.alloc(262144,65),fd=openSync(join(dir,'padding.h'),'wx');
    try {
      for(let i=0;bytes<2**30;i++) {
        padding.write(String(i%41).padStart(3,'0'));
        bytes+=writeSync(fd,padding,0,Math.min(2**30-bytes,padding.length));
      }
    } finally {closeSync(fd);}
  }
  write('.env','not uploaded');
  const env={...process.env,LOCALAPPDATA:dir,HOME:dir};
  delete env.ORCH_COMPUTE_SESSION;
  const cli=join(dir,'package/apps/orch-cli/compute/orch.cjs');
  await promisify(execFile)(process.execPath,['apps/orch-cli/compute/pack.mjs',join(dir,'package')],{windowsHide:true});
  const logged=new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[cli,'login',a.origin],{env,windowsHide:true,timeout:30000},(e,stdout,stderr)=>{
      if(e || !stdout.includes(a.account.workspace) || /orch_compute_/.test(stdout+stderr)) reject(Error('CLI grant failed: '+e?.code));
      else resolve();
    });
    let text='',started=false;
    child.stderr.on('data',chunk=>{
      text+=chunk;
      const code=text.match(/\d{13}\.[\w-]{43}/)?.[0];
      if(!code || started) return;
      started=true;
      a.call('/auth/compute/authorize',{method:'POST',body:{code,scope:'compute',direct:parallel}}).then(r=>{
        if(!r.ok) reject(Error('CLI authorize: '+r.status));
      },reject);
    });
  });
  await logged;
  const run=async(action,...args)=>JSON.parse((await promisify(execFile)(process.execPath,['--max-old-space-size=96',cli,'compute',action,dir,
    '--release','--arch','x86_64','--packages',names.join(','),'--out',out,...args],{env,windowsHide:true,encoding:'utf8',timeout:180000})).stdout);
  const plan=await run('plan');
  const existing=(...args)=>promisify(execFile)(process.execPath,[cli,'compute','workspace','build','--pin',plan.targets[0].node_id,...args],{env,windowsHide:true});
  if(!parallel) await assert.rejects(existing(),/直连设备/);
  assert.equal(plan.targets.length,names.length);assert.ok(!plan.files.includes('.env'));
  if(!parallel) assert.equal(plan.bytes,2**30);
  env.ORCH_COMPUTE_APPROVAL=plan.approval;
  const report=await run('build','--auto');
  assert.ok(report.ok && report.digest===plan.digest && report.key===plan.key);
  assert.equal(new Set(report.tasks.map(t=>t.node_id)).size,names.length);
  if(!parallel) assert.ok(report.tasks[0].sent>9*1024*1024 && report.tasks[0].sent<11*1024*1024);
  const resumed=JSON.parse((await promisify(execFile)(process.execPath,[cli,'compute','fetch',...report.tasks.map(t=>t.id),'--out',out],{env,windowsHide:true})).stdout);
  assert.ok(resumed.ok && resumed.folder!==report.folder);
  assert.deepEqual(resumed.tasks.map(t=>t.sha256),report.tasks.map(t=>t.sha256));
  for(const t of report.tasks) {
    const bytes=readFileSync(join(report.folder,t.file));
    assert.ok(names.includes(t.name) && bytes.subarray(0,4).equals(Buffer.from('\x7fELF')));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),t.sha256);
    assert.ok(JSON.parse(readFileSync(join(report.folder,t.id+'.events.json'))).length);
  }
  if(parallel) {
    assert.deepEqual(JSON.parse((await existing()).stdout).task.payload.args,['build','--frozen']);
    await assert.rejects(existing('--auto'));
    const manual=JSON.parse((await existing('--send')).stdout);
    assert.equal(manual.state,'awaiting_approval');
    assert.ok(manual.url.endsWith('/#task/'+manual.id));
    console.log('PASS CLI existing checkout requires a separate web approval');
  }
  await promisify(execFile)(process.execPath,[cli,'logout'],{env,windowsHide:true});
  await assert.rejects(run('plan'),/orch login/);
  console.log('PASS CLI login, plan, scoped approval, offline Cargo, ELF SHA-256, log index and logout:',report.tasks.length,'device(s),',plan.bytes,'source bytes');
}
