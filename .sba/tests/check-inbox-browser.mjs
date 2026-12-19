// Only called after local-inbox-preview created and retired its disposable node.
// Playwright is a local QA tool (can be resolved via NODE_PATH), not a Worker dependency.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { checkTurnTabs } from './turn-tabs.mjs';

export async function checkInbox(origin) {
  if(origin!=='http://127.0.0.1:4893') throw Error('browser QA requires disposable port 4893');
  const { chromium }=createRequire(import.meta.url)('playwright');
  const run=vm.runInThisContext(readFileSync(new URL('../../apps/web/tests/inbox.browser.cjs',import.meta.url),'utf8'),
    {filename:'inbox.browser.cjs'});
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(origin);
    await checkTransport(browser,page,origin);
    console.log(await run(page));
    await checkTurnTabs(page,origin);
  } finally { await browser.close(); }
}

async function checkTransport(browser,page,origin) {
  // Serve the same built HTML entirely from a route fixture. No requests
  // are allowed to leave this context, including the remote-looking origin.
  const html=await (await page.request.get(origin)).text();
  const tab=await browser.newPage({serviceWorkers:'block'});
  tab.setDefaultTimeout(6000);
  const requests=[];
  try {
    await tab.route('**/*',route=>{
      const request=route.request(), url=new URL(request.url());
      if(request.isNavigationRequest()) return route.fulfill({contentType:'text/html',body:html});
      requests.push(url.pathname);
      if(url.pathname==='/auth/session') return route.fulfill({status:307,headers:{Location:'/unexpected'}});
      return route.abort();
    });
    await tab.goto('http://orch-plaintext.invalid/');
    await tab.locator('#auth-wait:visible').filter({hasText:'HTTPS'}).waitFor();
    if(requests.length || await tab.locator('#token').isVisible()) throw Error('plaintext login was offered');
    await tab.goto(origin);
    await tab.locator('#auth-wait:visible').filter({hasText:'无法进入'}).waitFor();
    if(requests.join(',')!=='/auth/session' || await tab.locator('#token').isVisible())
      throw Error('unexpected API redirect or credential prompt');
    console.log('PASS: synthetic remote HTTP rejected before fetch; loopback API 307 not followed');
  } finally { await tab.close(); }
}
