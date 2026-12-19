// Only called in a fresh QA directory after the account fixture sanitized
// the environment. No existing profiles, listening instances or credentials.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const bin=name=>fileURLToPath(new URL('../../target/debug/'+name+(process.platform==='win32'?'.exe':''),import.meta.url));
const secret=()=>randomBytes(32).toString('hex');

function responsePolicy(headers) {
  assert.equal(headers['content-security-policy'],"frame-ancestors 'none'");
  assert.equal(headers['x-frame-options'],'DENY');
  assert.equal(headers['x-content-type-options'],'nosniff');
  assert.equal(headers['referrer-policy'],'no-referrer');
  assert.equal(headers['cache-control'],'private, no-store');
}

export async function checkNative(browser,home) {
  const cwd=join(home,'native'),admin=secret();
  mkdirSync(cwd);
  const child=spawn(bin('orch-daemon'),['--edition','local','--bind','127.0.0.1:0','--db',join(cwd,'local.db')],
    {env:{...process.env,ORCH_ADMIN_TOKEN:admin,ORCH_MASTER_SECRET:secret()},cwd,windowsHide:true,stdio:['ignore','pipe','ignore']});
  let ctx;
  try {
    const reader=createInterface({input:child.stdout});
    const [line]=await once(reader,'line',{signal:AbortSignal.timeout(10000)});
    const {event,addr:origin}=JSON.parse(line);
    assert.equal(event,'orch_daemon_listening');
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    const run=async(cred,...args)=>{
      const {stdout}=await promisify(execFile)(bin('orch-cli'),args,
        {cwd,windowsHide:true,timeout:15000,env:{...process.env,NO_PROXY:'127.0.0.1',ORCH_HUB_URL:origin,...cred}});
      return JSON.parse(stdout);
    };
    const manage=(...args)=>run({ORCH_ADMIN_TOKEN:admin},...args);
    ctx=await browser.newContext({serviceWorkers:'block'});
    await ctx.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=await ctx.newPage();
    page.setDefaultTimeout(15000);
    const index=await page.goto(origin+'/#resources/mcp');
    responsePolicy(index.headers());
    const anonymous=await ctx.request.get(origin+'/v1/mcp/tokens');
    assert.equal(anonymous.status(),401);
    responsePolicy(anonymous.headers());
    await page.locator('#token:visible').fill(admin);
    await page.getByRole('button',{name:'连接并查看任务'}).click();
    const empty=page.locator('#mcp-clients').getByText('暂无有效授权。');
    await empty.waitFor();
    const label='本机只读客户端';
    await page.locator('#mcp-label').fill(label);
    const ready=page.waitForResponse(r=>r.url()===origin+'/v1/mcp/tokens' && r.request().method()==='POST');
    await page.getByRole('button',{name:'签发受限令牌'}).click();
    const issued=await ready;
    assert.equal(issued.status(),201);
    responsePolicy(issued.headers());
    await page.locator('#mcp-output:visible').waitFor();
    const bearer=await page.locator('#mcp-secret').textContent();
    assert.ok(bearer.startsWith('orch_mcp_client2_'));
    const read=()=>run({ORCH_MCP_TOKEN:bearer},'tasks');
    assert.deepEqual(await read(),[]);
    const [client]=await manage('mcp-token-list');
    assert.equal(client.label,label);
    assert.deepEqual(client.scopes,['tasks_read']);
    assert.ok((await page.locator('#mcp-expiry').textContent()).includes(client.token_id));
    assert.equal((await manage('mcp-token-revoke',client.token_id)).revoked,true);
    await assert.rejects(read(),e=>e.code===1 && e.stderr.includes('-32003') && !e.stdout);
    await page.locator('[data-action="refresh"]').click();
    await empty.waitFor();
    assert.ok(!(await page.locator('#mcp-secret').textContent()));
    // The generated policy must allow only the application's two scripts.
    const blocked=await page.evaluate(()=>new Promise(resolve=>{
      document.addEventListener('securitypolicyviolation',e=>resolve(e.effectiveDirective==='script-src-elem'),{once:true});
      const test=document.createElement('script');
      test.textContent='void 0';
      document.body.appendChild(test);
      setTimeout(()=>resolve(false),1500);
    }));
    assert.ok(blocked,'non-bundled inline script was not blocked');
    console.log('PASS Chrome Native: private headers, CSP, admin login, Web issuance, CLI access, revocation and denial');
  } finally {
    try {await ctx?.close();} finally {
      if(child.pid && child.exitCode===null && child.signalCode===null) {
        const stopped=once(child,'exit',{signal:AbortSignal.timeout(10000)});
        child.kill();
        await stopped;
      }
    }
  }
}
