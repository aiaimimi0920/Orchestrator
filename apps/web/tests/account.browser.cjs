// playwright-cli run-code --filename=... : only against local-account-preview.
async page=>{
  const origin=new URL(page.url()).origin;
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('loopback account preview required');
  const check=(test,msg)=>{if(!test)throw Error(msg);};
  const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  const button=name=>page.getByRole('button',{name});
  async function assertGateOnly() {
    await page.locator('#naccount-landing:visible').waitFor();
    check(await page.locator('#workspace-rail').isHidden() && await page.locator('#workspace-bar').isHidden(),
      'workspace chrome leaked before login');
    check(await page.locator('#page-settings').isHidden() && await page.locator('#page-inbox').isHidden(),
      'workspace panel leaked before login');
  }
  async function login(sub) {
    await assertGateOnly();
    await button('使用 NAccount 登录').click();
    const u=new URL(page.url());
    check(u.hostname==='127.0.0.1' && u.pathname==='/login','preview fixture required');
    await page.getByRole('link',{name:`演示账号 ${sub}`}).click();
    await page.locator('#page-inbox:visible').waitFor();
    check(await page.locator('#workspace-rail').isVisible() && await page.locator('#workspace-bar').isVisible(),
      'workspace chrome missing after login');
    await page.locator('#tasks-list').getByText(`${sub} 的待审批示例`).waitFor();
    check(!(await page.locator('#tasks-list').innerText()).includes(`${sub==='A'?'B':'A'} 的待审批示例`),'wrong owner');
    check(!/[?](code|state)=/.test(page.url()),'callback parameters leaked');
  }
  async function logout() {
    await page.locator('a[data-nav="settings"]').click();
    await button('退出当前工作区').click();
    await assertGateOnly();
  }
  await page.goto(origin+'/#settings');
  await assertGateOnly();
  await page.goto(origin);
  await login('A');
  const tab=await page.context().newPage();
  try {
    await tab.goto(origin+'/#compose');
    await tab.getByLabel('任务标题',{exact:true}).fill('A 的不确定提交');
    await tab.locator('#task-cmd').fill('synthetic-only');
    await tab.locator('#task-approval').check();
    // Drop this request before the write; the separate 4893 walk covers
    // the opposite case (commit, then lose the receipt).
    await tab.route(origin+'/v1/task-submissions',route=>route.fulfill({status:504,body:'timeout'}),{times:1});
    await tab.getByRole('button',{name:'创建并跟踪任务'}).click();
    await tab.locator('#notice').filter({hasText:'不要重复提交'}).waitFor();
    const marker=()=>tab.evaluate(()=>sessionStorage.getItem('orch.pending.v1'));
    const before=JSON.parse(await marker());
    check(Object.keys(before).sort().join(',')==='key,workspace' && /^[a-f0-9]{32}$/.test(before.key)
      && /^[a-f0-9]{64}$/.test(before.workspace),'wrong pending marker');
    await tab.reload();
    await tab.locator('#pending-submission:visible').waitFor();
    check(JSON.parse(await marker()).key===before.key,'lost key on reload');
    await tab.getByRole('button',{name:'核对原提交'}).click();
    await tab.locator('#notice').filter({hasText:'在途'}).waitFor();
    await tab.getByLabel('任务标题',{exact:true}).fill('A 的未提交草稿');
    await logout();
    await tab.locator('#naccount-form:visible').waitFor();
    check(await tab.locator('#task-title').inputValue()==='','old draft remained');
    check(await marker()===null,'pending key survived account change');
    await login('B');
    await tab.locator('#page-inbox:visible').waitFor();
    check(await marker()===null && await tab.locator('#pending-submission').isHidden(),'B received A pending key');
    await page.setViewportSize({width:320,height:740});
    check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'narrow overflow');
    await page.locator('#tasks-list a').first().click();
    await page.locator('#detail-title').getByText('B 的待审批示例').waitFor();
    await page.reload();await page.locator('#detail-title').getByText('B 的待审批示例').waitFor();
    check(await page.evaluate(()=>!document.cookie.includes('orch_session')&&!sessionStorage.getItem('orch_admin_token')),'exposed session');
    await logout();check(!errors.length,errors.join('; '));
  } finally { await tab.close(); }
  return 'PASS: login, owner-specific inbox, cross-tab logout + draft reset, second account, 320px detail, reload and logout';
}
