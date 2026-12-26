// Optional browser leg of cloud-launch-smoke. Only synthetic data on loopback.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';

function project() {
  const dir=mkdtempSync(join(tmpdir(),'orch-cargo-'));
  for(const [name,content] of Object.entries({
    'Cargo.toml':'[workspace]\nmembers=["part"]\n[package]\nname="demo"\nversion="0.1.0"\nedition="2021"\n[dependencies]\npart={path="part"}\n',
    'src/main.rs':'//'+ 'a'.repeat(131069)+'跨块'+ 'b'.repeat(150000)+'\nfn main() { part::check(); }',
    'part/Cargo.toml':'[package]\nname="part"\nversion="0.1.0"\nedition="2021"\n',
    'part/src/lib.rs':'pub fn check() { println!("fixture"); }',
    'Cargo.lock':'version = 4\n[[package]]\nname="demo"\nversion="0.1.0"\ndependencies=["part"]\n[[package]]\nname="part"\nversion="0.1.0"\n',
    '.env':'NOT_FOR_UPLOAD=fixture', 'target/ignored.rs':'compile_error!("ignored");',
  })) {
    mkdirSync(join(dir,name,'..'),{recursive:true});
    writeFileSync(join(dir,name),content);
  }
  return dir;
}

async function verifyCenter(page,origin) {
  const proof=randomBytes(32).toString('base64url'),until=Date.now()+300000;
  const code=until+'.'+createHash('sha256').update(`orch-cli:${origin}:${until}:${proof}`).digest('base64url');
  const request=(path,body,token)=>fetch(origin+'/auth/compute/'+path,{method:body?'POST':'GET',redirect:'error',
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal((await request('exchange',{proof,until})).status,202);
  assert.equal((await request('authorize',{code,scope:'compute'})).status,403);
  await page.locator('a[data-nav="settings"]').click();
  await page.locator('#cli-code').fill(code);
  await page.locator('#cli-authorize button').click();
  await page.locator('#decision-prompt').filter({hasText:code.slice(-8)}).waitFor();
  await page.locator('#decision-apply').click();
  await page.locator('#notice').filter({hasText:'已授权 CLI'}).waitFor();
  const race=await Promise.all([0,1].map(()=>request('exchange',{proof,until})));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,401]);
  const {token}=await race.find(r=>r.ok).json();
  assert.equal((await request('session',null,token)).status,200);
  assert.equal((await request('v1/settings',null,token)).status,403);
  assert.equal((await request('v1/cloud-control',{action:'recover'},token)).status,403);
  assert.equal((await request('v1/tasks/task_s'+'0'.repeat(32)+'/approve',{approved:true},token)).status,403);
  assert.equal((await request('logout',{},token)).status,200);
  assert.equal((await request('session',null,token)).status,401);
  await page.locator('a[data-nav="artifacts"]').click();
  const output=page.locator('#artifact-live .artifact-line').filter({has:page.locator('[data-action="artifact-save"]')}).first();
  await output.waitFor();
  const hash=(await output.locator('code').textContent()).split(' ')[1];
  const download=page.waitForEvent('download');
  await output.locator('button').click();
  const data=readFileSync(await (await download).path());
  assert.equal(createHash('sha256').update(data).digest('hex'),hash);
  const history=page.locator('#artifact-history .artifact-line').first();
  await history.getByText(/含排队/).waitFor();
  await history.locator('a').click();await page.waitForURL(/#task\/task_/);
  console.log('PASS Chrome single-use CLI grant, scope, revocation, artifact SHA-256 and history');
}

export async function browserProject({origin,issuerOrigin},id,core,exe,parallel=false) {
  for(const addr of [origin,issuerOrigin]) assert.match(addr,/^http:\/\/127\.0\.0\.1:\d+$/);
  const {chromium}=createRequire(import.meta.url)(resolve(core));
  const browser=await chromium.launch({executablePath:resolve(exe),headless:true,args:['--disable-background-networking',
    '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const page=await browser.newPage({serviceWorkers:'block'}),errors=[];
  page.setDefaultTimeout(15000);
  await page.addInitScript(()=>{window.showSaveFilePicker=undefined;});
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',r=>[origin,issuerOrigin].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
  try {
    await page.goto(origin);
    await page.getByRole('button',{name:'使用 NAccount 登录'}).click();
    await page.getByRole('link',{name:'演示账号 A'}).click();
    if(!parallel) await verifyCenter(page,origin);
    await page.locator('a[data-nav="pool"]').click();
    const row=page.locator('.pool-unit').filter({has:page.locator(`[data-action="pool-price"][data-id="${id}"]`)});
    await row.locator('.pool-label').click();
    await row.getByText('可取回',{exact:false}).first().waitFor();
    await row.locator('[data-action="pool-price"]').click();
    await page.locator('#unit-cents').fill('7');await page.locator('#unit-minutes').fill('20');
    await page.locator('[data-action="pool-price-save"]').click();
    await row.getByText(/7 美分\/小时/).waitFor();
    await row.locator('[data-action="pool-compose"]').click();
    await page.locator('#task-title').fill('Chrome offline Cargo');
    const dir=project();
    if(parallel) {
      await page.locator('#compute-preset').selectOption('test');
      await page.locator('#project-files').setInputFiles(dir);
      await page.locator('#parallel-packages').fill('demo, part');
      await page.locator('[data-action="parallel-project"]').click();
      await page.locator('#decision-prompt').filter({hasText:'cargo test'}).waitFor();
      const receipt=page.waitForResponse(r=>r.url().endsWith('/v1/workflow-submissions'),{timeout:90000});
      await page.locator('#decision-apply').click();
      const response=await receipt;
      assert.ok(response.ok());
      await page.waitForURL(/#task\/task_[a-z0-9]+$/);
      assert.deepEqual(errors,[]);
      return (await response.json()).workflow.tasks;
    }
    assert.ok(await page.locator('#allow-wake').isChecked());
    await page.locator('#max-cents').fill('8');
    await page.locator('#project-files').setInputFiles(dir);
    await page.locator('[data-action="stage-project"]').click();
    const prompt=page.locator('#decision-prompt');await prompt.waitFor({timeout:60000});
    assert.match(await prompt.textContent(),/5 个文件/);
    assert.doesNotMatch(await prompt.textContent(),/\.env|ignored\.rs/);
    await page.locator('#decision-apply').click();
    await page.locator('#project-result').filter({hasText:'已分发'}).waitFor({timeout:70000});
    const edit='pub fn check() { println!("small edit"); }';
    writeFileSync(join(dir,'part/src/lib.rs'),edit);
    await page.locator('#project-files').setInputFiles(dir);
    await page.locator('[data-action="stage-project"]').click();
    await page.locator('#decision-apply').click();
    await page.locator('#project-result').filter({hasText:`· ${Buffer.byteLength(edit)} B 已上传`}).waitFor({timeout:70000});
    assert.equal(await page.locator('#task-cmd').inputValue(),'cargo');
    assert.ok(await page.locator('#task-approval').isChecked());
    await page.getByRole('button',{name:'创建并跟踪任务'}).click();
    await page.waitForURL(/#task\/task_[a-z0-9]+$/);
    assert.deepEqual(errors,[]);
    return page.url().split('/').at(-1);
  } catch(err) {
    console.error('Chrome fixture:',errors,await page.locator('#notice,#capacity-result,#project-result,#price-error').allTextContents());
    throw err;
  } finally {await browser.close();}
}
