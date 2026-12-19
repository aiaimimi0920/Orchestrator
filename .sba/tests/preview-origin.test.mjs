// Two disposable workerd instances; "source" is a synthetic production control.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setDefaultResultOrder} from 'node:dns';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

test('explicit preview origin isolates redirects, grants, sessions and writes',async()=>{
  const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
  const base=join(root,'target','origin-rehearsal');
  mkdirSync(base,{recursive:true});assert.ok(realpathSync(base).startsWith(root+sep));
  const home=mkdtempSync(join(base,'run-'));
  for(const key of Object.keys(process.env))
    if(!/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)) delete process.env[key];
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','WRANGLER_HOME','TMP','TEMP','TMPDIR']) process.env[key]=home;
  Object.assign(process.env,{CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(base,'wrangler.log')});
  // Wrangler's build helper may retain its cwd until Node exits on Windows.
  assert.ok(!readdirSync(base).some(name=>/^(\.env|\.dev\.vars)/i.test(name)));
  const cwd=process.cwd();process.chdir(base);
  setDefaultResultOrder('ipv4first');
  const fixtures=[];
  try {
    const {LocalUser,localFixture}=await import('./account-fixture.mjs');
    async function start(port,localhost,clientId) {
      const origin=`http://${localhost?'localhost':'127.0.0.1'}:${port}`;
      const fixture=await localFixture(port,{localhost,clientId,dryRun(file){
        const {vars}=JSON.parse(readFileSync(file,'utf8'));
        assert.equal(vars.ORCH_APP_ORIGIN,origin);assert.equal(vars.NACCOUNT_CLIENT_ID,clientId);
        assert.match(vars.NACCOUNT_TEST_ISSUER,/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
      }});
      fixtures.push(fixture);
      return {...fixture,clientId,user:new LocalUser(origin)};
    }
    const source=await start(4896,false,'synthetic-source'),preview=await start(4897,true,'synthetic-preview');
    assert.notEqual(new URL(source.origin).hostname,new URL(preview.origin).hostname);
    assert.notEqual(source.issuerOrigin,preview.issuerOrigin);
    // Same listener, wrong URL host. Even a matching Origin header cannot fix it.
    const alias=new LocalUser('http://127.0.0.1:4897');
    assert.equal((await alias.call('/v1/health')).status,200);
    assert.deepEqual(await (await alias.call('/auth/session')).json(),{mode:'naccount',configured:false,session:null});
    assert.equal((await alias.call('/auth/login',{method:'POST',headers:{Origin:preview.origin}})).status,421);
    async function begin(side) {
      const response=await side.user.call('/auth/login',{method:'POST'});
      assert.equal(response.status,303);
      const auth=new URL(response.headers.get('location'));
      assert.equal(auth.origin+auth.pathname,side.issuerOrigin+'/login');
      assert.equal(auth.searchParams.get('redirect_uri'),side.origin+'/auth/callback');
      assert.equal(auth.searchParams.get('client_id'),side.clientId);
      assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
      auth.searchParams.set('subject','A');
      const issued=await fetch(auth,{redirect:'manual',signal:AbortSignal.timeout(10000)});
      assert.equal(issued.status,303);
      const cb=new URL(issued.headers.get('location'));
      assert.equal(cb.origin+cb.pathname,side.origin+'/auth/callback');
      assert.equal(cb.searchParams.get('state'),auth.searchParams.get('state'));
      return cb.pathname+cb.search;
    }
    async function finish(side,callback) {
      const res=await side.user.call(callback);
      assert.equal(res.status,303);assert.equal(res.headers.get('location'),'/#inbox');
      side.user.account=(await (await side.user.call('/auth/session')).json()).session;
      assert.ok(side.user.account?.guard);
    }
    const wrongOrigin={Origin:source.origin};
    const denied=await preview.user.call('/auth/login',{method:'POST',headers:wrongOrigin});
    assert.equal(denied.status,403);assert.equal(denied.headers.has('location'),false);
    const callback=await begin(source);
    function transplant(from,to) {
      const other=new LocalUser(to.origin);other.jar=new Map(from.user.jar);other.account=from.user.account;
      return other;
    }
    const crossed=await transplant(source,preview).call(callback);
    assert.equal(crossed.status,303);assert.equal(crossed.headers.get('location'),'/?login=failed');
    await finish(source,callback);await finish(preview,await begin(preview));
    for(const [from,to] of [[source,preview],[preview,source]]) {
      const other=transplant(from,to);
      assert.equal((await (await other.call('/auth/session')).json()).session,null);
      assert.equal((await other.call('/v1/tasks')).status,401);
      assert.equal((await to.user.call('/v1/tasks')).status,200);
    }
    for(const path of ['/v1/tasks','/auth/logout'])
      assert.equal((await preview.user.call(path,{method:'POST',headers:wrongOrigin})).status,403);
    assert.equal((await preview.user.call('/v1/tasks')).status,200);
  } finally {
    try {await Promise.all(fixtures.map(f=>f.close()));} finally {
      process.chdir(cwd);
      assert.ok(realpathSync(home).startsWith(realpathSync(base)+sep));rmSync(home,{recursive:true,force:true,maxRetries:5});
    }
  }
});
