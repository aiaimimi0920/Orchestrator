// node .sba/tests/loom-account-chrome.mjs <local playwright-core directory> <chrome executable>
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {runInThisContext} from 'node:vm';
import {normalizeLoomCatalog} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

const [core,exe]=process.argv.slice(2);
if(!core || !exe) throw Error('supply installed playwright-core and Chrome; no downloads');
const library=resolve(core),executablePath=resolve(exe);
// Chrome resolves its *default path* using the Windows environment when
// checking that Playwright's new temporary --user-data-dir is non-default.
const chromePaths=Object.fromEntries(['USERPROFILE','APPDATA','LOCALAPPDATA'].map(k=>[k,process.env[k]]));
const home=mkdtempSync(join(tmpdir(),'orch-chrome-acceptance-'));
for(const k of Object.keys(process.env)) if(!/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)) delete process.env[k];
for(const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','WRANGLER_HOME','TMP','TEMP','TMPDIR']) process.env[k]=home;
Object.assign(process.env,{CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:home+'/wrangler.log'});
process.chdir(home);
const {chromium}=createRequire(import.meta.url)(library);
const {localFixture,LocalUser}=await import('./account-fixture.mjs');
const fixture=await localFixture(4894);
let browser;
try {
  for(const sub of ['A','B']) {
    const user=new LocalUser(fixture.origin);await user.login(sub);
    assert.equal((await user.call('/v1/tasks',{method:'POST',body:{title:`${sub} 的待审批示例`,requires_approval:true,
      payload:{kind:'build_test',command:'node',args:['--version'],env:{}}}})).status,201);
    assert.ok((await user.call('/auth/logout',{method:'POST'})).ok);
  }
  browser=await chromium.launch({executablePath,headless:true,env:{...process.env,...chromePaths},args:['--disable-background-networking',
    '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const ctx=await browser.newContext({serviceWorkers:'block'});
  const local=new Set([fixture.origin,fixture.issuerOrigin]);
  await ctx.route('**/*',route=>local.has(new URL(route.request().url()).origin)?route.continue():route.abort());
  const page=await ctx.newPage();page.setDefaultTimeout(10000);
  const landing=await page.goto(fixture.origin);
  assert.equal(landing.headers()['content-security-policy'],"frame-ancestors 'none'");
  assert.equal(landing.headers()['x-frame-options'],'DENY');
  const existing=readFileSync(new URL('../../apps/web/tests/account.browser.cjs',import.meta.url),'utf8');
  console.log(await runInThisContext(existing)(page));

  const machine=new LocalUser(fixture.origin);
  const reg=await machine.call('/v1/loom/enroll',{method:'POST',body:fixture.enrollment.issue('A')});
  assert.equal(reg.status,200);const {workspace,loomId}=await reg.json();
  await page.getByRole('button',{name:'使用 NAccount 登录'}).click();
  await page.getByRole('link',{name:'演示账号 A'}).click();
  await page.locator('#page-inbox:visible').waitFor();
  await checkAccountEdits(page,ctx,fixture.origin);
  await checkMcpClients(page,ctx,fixture.origin);
  await page.locator('a[data-nav="resources"]').click();
  const control=action=>page.locator(`#looms-list [data-action="catalog-${action}"]`);
  const decide=async(action)=>{
    await control(action).click();
    const response=page.waitForResponse(r=>r.url()===`${fixture.origin}/v1/looms/${loomId}/access/1`);
    await page.locator('#decision-apply').click();assert.equal((await response).status(),200);
  };
  await decide('allow');await control('withdraw').waitFor();
  const {sampleHierarchyV3}=JSON.parse(readFileSync(new URL('./fixtures/loom-naccount-v1.json',import.meta.url))).domainCatalog;
  const catalog=normalizeLoomCatalog(loomId,sampleHierarchyV3);
  const send=()=>machine.call(`/w/${workspace}/v1/looms/${loomId}/publish`,{method:'PUT',
    body:fixture.enrollment.publish('A',workspace,loomId,1,catalog)});
  assert.equal((await send()).status,200);
  await page.reload();await page.getByText(/修订 #1 · 3 项/).click();
  await page.getByText('MacBook Otter',{exact:true}).waitFor();
  assert.equal(await page.locator('#nodes-list').getByText('MacBook Otter').count(),0);
  await decide('withdraw');
  await page.locator('#looms-list').getByText(/已停用，需重新登记/).waitFor();
  assert.equal(await page.locator('#looms-list').getByText('MacBook Otter').count(),0);
  assert.equal((await send()).status,403);
  console.log(`PASS Chrome ${browser.version()}: real owner controls, signed directory readback, withdrawal and denied replay`);
  if(process.argv.includes('--check-native')) {
    await ctx.close();
    const {checkNative}=await import('./native-admin-chrome.mjs');
    await checkNative(browser,home);
  }
} finally {try {await browser?.close();} finally {await fixture.close();}}

async function checkMcpClients(page,ctx,origin) {
  const route=origin+'/#resources/mcp';
  const other=await ctx.newPage();other.setDefaultTimeout(10000);
  const clients=p=>p.locator('#mcp-clients');
  const button=p=>clients(p).locator('button[data-action="revoke-client"]');
  try {
    await page.goto(route);
    await clients(page).getByText('暂无有效授权。').waitFor();
    await page.locator('#mcp-label').fill('双标签只读客户端');
    await page.getByRole('button',{name:'签发受限令牌'}).click();
    await page.locator('#mcp-output:visible').waitFor();
    await button(page).waitFor();
    assert.ok((await page.locator('#mcp-secret').textContent()).startsWith('orch_mcp_client2_'));
    await other.setViewportSize({width:320,height:740});
    await other.goto(route);
    await button(other).waitFor();
    assert.ok(!(await clients(other).textContent()).includes('orch_mcp_'));
    assert.ok(await other.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'MCP client page overflow');
    await button(other).click();
    await other.keyboard.press('Escape');
    await button(other).click();
    await other.locator('#decision-apply').click();
    await clients(other).getByText('暂无有效授权。').waitFor();
    await page.locator('[data-action="refresh"]').click();
    await clients(page).getByText('暂无有效授权。').waitFor();
    assert.ok(!(await page.locator('#mcp-secret').textContent()));
    assert.equal(await page.locator('#mcp-output').isVisible(),false);
    console.log('PASS Chrome: issue, metadata-only list, dismiss, revoke and clear stale secret across tabs');
  } finally {await other.close();}
}

async function checkAccountEdits(first,ctx,origin) {
  const id='本地测试 / 同名 100%';
  const editUrl=origin+'/v1/account-changes';
  // Chrome can discard an intercepted no-store body before CDP reads it.
  // Assert browser status/UI and independently read the committed record.
  const observer=new LocalUser(origin);
  await observer.login('A');
  const accounts=async()=>{
    const response=await observer.call('/v1/accounts');
    assert.equal(response.status,200);
    return response.json();
  };
  const open=async page=>{
    await page.goto(origin+'/#resources/accounts');
    await page.getByText('添加或替换账号',{exact:true}).click();
    await page.locator('#acc-provider').selectOption('generic_o_auth');
    await page.locator('#acc-id').fill(id);
  };
  const submit=async(page,secret)=>{
    await page.locator('#acc-secret').fill(secret);
    await page.getByRole('button',{name:'保存托管账号'}).click();
  };
  const waitEdit=page=>page.waitForResponse(r=>r.url()===editUrl);
  const confirm=async(page,status)=>{
    const response=waitEdit(page);
    await page.locator('#decision-apply').click();
    const result=await response;
    assert.equal(result.status(),status);
  };
  const second=await ctx.newPage();
  second.setDefaultTimeout(10000);
  try {
    await open(first);
    const created=waitEdit(first);
    await submit(first,'initial-fixture-only');
    assert.equal((await created).status(),200);
    const [original]=await accounts();
    assert.equal(original.account_id,id);
    await first.locator('#accounts-list').getByText(/凭据版本/).waitFor();
    await open(second);
    await second.locator('#accounts-list').getByText(/凭据版本/).waitFor();
    await submit(second,'late-fixture-only');
    await second.locator('#decision-apply').waitFor();
    await first.locator('#acc-id').fill(id);
    await first.locator('#acc-provider').selectOption('generic_o_auth');
    await submit(first,'winning-fixture-only');
    await confirm(first,200);
    const [winner]=await accounts();
    assert.equal(winner.account_id,id);
    assert.notEqual(winner.credential_revision,original.credential_revision);
    await confirm(second,409);
    await second.locator('#notice').filter({hasText:/本次未写入/}).waitFor();
    assert.equal(await second.locator('#acc-secret').inputValue(),'late-fixture-only');
    await second.locator('#accounts-list').getByText(new RegExp(winner.credential_revision.slice(0,8))).waitFor();
    await second.locator('#accounts-list [data-action="cooldown"]').click();
    await confirm(second,200);
    const [cooled]=await accounts();
    assert.equal(cooled.credential_revision,winner.credential_revision);
    assert.ok(cooled.cooldown_until_ms>Date.now());
    await second.locator('#accounts-list').getByText(/冷却至/).waitFor();
    await second.locator('#accounts-list [data-action="remove-account"]').click();
    await confirm(second,200);
    assert.deepEqual(await accounts(),[]);
    await second.locator('#accounts-list').getByText('暂无托管账号').waitFor();
    console.log('PASS: account rotation wins once, stale tab retains draft, conditional cooldown and removal');
  } finally { await second.close();await observer.call('/auth/logout',{method:'POST'}); }
}
