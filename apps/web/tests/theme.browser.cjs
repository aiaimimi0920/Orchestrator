// playwright-cli run-code --filename=apps/web/tests/theme.browser.cjs
// Run in a fresh browser profile against an isolated loopback console.
async page => {
  if (new URL(page.url()).hostname !== '127.0.0.1') throw Error('Loopback console required');
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const themeGroup = page.getByRole('radiogroup', { name: '外观' });
  const darkRadio = themeGroup.getByRole('radio', { name: '深色' });
  const lightRadio = themeGroup.getByRole('radio', { name: '浅色' });
  const draft = page.getByRole('textbox', { name: '任务标题' });
  const colors = () => page.evaluate(() => ({
    shell: getComputedStyle(document.documentElement).backgroundColor,
    input: getComputedStyle(document.getElementById('task-search')).backgroundColor,
    scheme: getComputedStyle(document.documentElement).colorScheme,
  }));
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.setViewportSize({ width: 1280, height: 800 });
  check(await page.locator('#workspace-rail').isHidden() && await page.locator('#workspace-bar').isHidden(),
    'workspace chrome must stay hidden before login');
  if (await page.locator('#token').isVisible()) {
    await page.locator('#token').fill('orch_dev_admin_token_change_me');
    await page.getByRole('button', { name: '连接并查看任务' }).click();
  } else {
    await page.getByRole('button', { name: '使用 NAccount 登录' }).click();
    await page.getByRole('link', { name: '演示账号 A' }).click();
  }
  await page.locator('#workspace-rail:visible').waitFor();
  await page.locator('a[data-nav="settings"]').click();
  await themeGroup.waitFor({ state: 'visible' });
  const dark = await colors();
  check(await darkRadio.isChecked() && dark.shell === 'rgb(11, 14, 20)' && dark.input === 'rgb(21, 28, 40)', 'dark defaults');
  check(await fits(), 'wide layout overflow');
  await page.locator('a[data-nav="compose"]').click();
  await draft.fill('不应丢失的草稿');
  await page.locator('a[data-nav="settings"]').click();
  await darkRadio.focus();
  await darkRadio.press('ArrowRight');
  check(await lightRadio.isChecked() && (await colors()).scheme === 'light', 'keyboard light mode');
  check(await page.locator('#task-title').inputValue() === '不应丢失的草稿', 'theme reset the draft');
  check(await lightRadio.evaluate(el => getComputedStyle(el.nextElementSibling).outlineWidth === '2px'), 'keyboard focus not visible');
  await page.reload();
  await themeGroup.waitFor({ state: 'visible' });
  check(await lightRadio.isChecked() && (await colors()).shell === 'rgb(238, 242, 246)', 'light persistence');
  await page.setViewportSize({ width: 320, height: 700 });
  check(await fits(), 'narrow light overflow');
  await themeGroup.getByText('深色').click();
  check(await fits() && (await colors()).shell === dark.shell, 'narrow dark layout');
  await page.reload();
  await themeGroup.waitFor({ state: 'visible' });
  check(await darkRadio.isChecked(), 'dark persistence');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('a[data-nav="compose"]').click();
  await draft.fill('');
  return 'PASS: Gateway V2 dark/light, segmented keyboard focus, draft, reload, 1280px and 320px layouts';
}
