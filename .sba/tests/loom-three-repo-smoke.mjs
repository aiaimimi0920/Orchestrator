// Real three-repository loopback integration smoke:
//   1. Real NAccount (`melody-auth` Hono app + SQLite migrations 0001..0056 + RS256 JWKS + S2S scopes)
//   2. Real Orchestrator (`workerd` AccountHub + BrowserGrant + WASM MCP + live `NACCOUNT_ORCH_BINDING_STATUS=1`)
//   3. Real Loom (`loom-daemon.exe` subprocesses with DPAPI installation keys, hierarchy filter, outbox & `/receipt` recovery)
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer,request as httpRequest} from 'node:http';
import {dirname,join,sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const orchRoot=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const projectsRoot=dirname(orchRoot);
const loomExeSource=join(projectsRoot,'Loom','target','debug','loom-daemon.exe');
const naccountServerDir=join(projectsRoot,'NAccount','melody-auth','server');
const tsxCli=join(naccountServerDir,'node_modules','tsx','dist','cli.mjs');
const linshiBase='C:/Users/Public/nas_home/AI/GameEditor/linshi';

assert.ok(existsSync(loomExeSource),`missing built Loom binary: ${loomExeSource}`);
assert.ok(existsSync(tsxCli),`missing NAccount tsx runner: ${tsxCli}`);

const smokeBase=join(orchRoot,'target','three-repo-smoke');
mkdirSync(smokeBase,{recursive:true});
assert.ok(realpathSync(smokeBase).startsWith(orchRoot+sep));
const home=mkdtempSync(join(smokeBase,'run-'));
for(const k of Object.keys(process.env)) if(/^(CLOUDFLARE_|CF_API_|WRANGLER_)/i.test(k)) delete process.env[k];
for(const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','WRANGLER_HOME','TMP','TEMP','TMPDIR']) process.env[k]=home;
Object.assign(process.env,{CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(home,'wrangler.log')});

const {unstable_dev}=await import('wrangler');
const {workerConfig}=await import('../worker-package.mjs');
const {LocalUser}=await import('./account-fixture.mjs');

async function reserveLoopbackPort() {
  const srv=createServer();
  await new Promise((ok,no)=>srv.once('error',no).listen(0,'127.0.0.1',ok));
  const port=srv.address().port;
  await new Promise(done=>srv.close(done));
  return port;
}

const authPort=await reserveLoopbackPort();
const orchPublicPort=await reserveLoopbackPort();
const workerdPort=await reserveLoopbackPort();
const authOrigin=`http://127.0.0.1:${authPort}`;
const orchOrigin=`http://127.0.0.1:${orchPublicPort}`;

const orchWebClientId='orch-web-three-repo';
const loomClientId='loom-desktop-three-repo';
const orchS2sClientId='orch-s2s-three-repo';
const orchS2sSecret=randomBytes(24).toString('base64url');
const harnessSecret=randomBytes(24).toString('hex');

mkdirSync(linshiBase,{recursive:true});
const naccountTempDir=mkdtempSync(join(linshiBase,'naccount-three-repo-'));
writeFileSync(join(naccountTempDir,'package.json'),JSON.stringify({type:'module'}));
const naccountEntry=join(naccountTempDir,'serve-real-naccount.mts');
const srcBase=join(naccountServerDir,'src').replaceAll('\\','/');
const migrationsDir=join(naccountServerDir,'migrations','sqlite').replaceAll('\\','/');

writeFileSync(naccountEntry,`
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import app from 'index'
import { adapterConfig, typeConfig } from 'configs'
import { appModel, userModel } from 'models'
import { kvService } from 'services'

const authOrigin = ${JSON.stringify(authOrigin)}
const orchOrigin = ${JSON.stringify(orchOrigin)}
const orchWebClientId = ${JSON.stringify(orchWebClientId)}
const loomClientId = ${JSON.stringify(loomClientId)}
const orchS2sClientId = ${JSON.stringify(orchS2sClientId)}
const orchS2sSecret = ${JSON.stringify(orchS2sSecret)}
const harnessSecret = ${JSON.stringify(harnessSecret)}
const migrationsDir = ${JSON.stringify(migrationsDir)}

const typedVars = {
  AUTH_SERVER_URL: authOrigin,
  NACCOUNT_LOOM_CLIENT_ID: loomClientId,
  NACCOUNT_ORCH_CLIENT_ID: orchS2sClientId,
  NACCOUNT_ORCH_ORIGIN: orchOrigin,
  NACCOUNT_ALLOW_LOOPBACK_LOOM: '1',
  ENABLE_USER_APP_CONSENT: true,
  ENABLE_SIGN_IN_LOG: false,
  ENABLE_USER_ATTRIBUTE: false,
  ENABLE_ORG: false,
  OTP_MFA_IS_REQUIRED: false,
  SMS_MFA_IS_REQUIRED: false,
  EMAIL_MFA_IS_REQUIRED: false,
  ENFORCE_ONE_MFA_ENROLLMENT: [],
  SUPPORTED_LOCALES: ['zh', 'en'],
  BLOCKED_POLICIES: [],
  EMBEDDED_AUTH_ORIGINS: [],
  AUTH_CODE_VERIFIER_THRESHOLD: 5,
  SPA_ACCESS_TOKEN_EXPIRES_IN: 1800,
  S2S_ACCESS_TOKEN_EXPIRES_IN: 300,
  SPA_REFRESH_TOKEN_EXPIRES_IN: 86400,
  ID_TOKEN_EXPIRES_IN: 1800,
  AUTHORIZATION_CODE_EXPIRES_IN: 300,
  SERVER_SESSION_EXPIRES_IN: 3600,
  PG_CONNECTION_STRING: '',
}
;(globalThis as any).process.env = { ...process.env, ...typedVars }

function toSqliteQuery(query: string, params: unknown[]) {
  let out = query
  for (let i = params.length; i >= 1; i--) out = out.replaceAll('$' + i, '?')
  return out
}

const normRow = <T>(r: T): T => (r && typeof r === 'object' ? { ...r } : r)
const normParams = (params: unknown[]) =>
  params.map((p) => (typeof p === 'boolean' ? Number(p) : (p === undefined ? null : p))) as any[]

function wrapD1(db: DatabaseSync): D1Database {
  const execTx = <T>(fn: () => T): T => {
    db.exec('BEGIN')
    try { const res = fn(); db.exec('COMMIT'); return res }
    catch (e) { db.exec('ROLLBACK'); throw e }
  }
  return {
    batch: async (stmts: Array<{ _batchExec?: () => unknown }>) =>
      execTx(() => stmts.map((s) => (typeof s._batchExec === 'function' ? s._batchExec() : null))),
    prepare: (query: string) => {
      const isReader = /^\\s*(SELECT|PRAGMA|WITH)\\b|\\bRETURNING\\b/i.test(query)
      return {
        bind: (...rawParams: unknown[]) => {
          const params = normParams(rawParams)
          const sql = toSqliteQuery(query, params)
          return {
            _batchExec: () => {
              const stmt = db.prepare(sql)
              if (isReader) return { success: true, results: stmt.all(...params).map(normRow) }
              const r = stmt.run(...params)
              return { success: true, results: [], meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }
            },
            all: async () => ({ results: db.prepare(sql).all(...params).map(normRow) }),
            first: async () => normRow(db.prepare(sql).get(...params)) ?? null,
            run: async () => {
              const r = db.prepare(sql).run(...params)
              return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }
            },
          }
        },
        _batchExec: () => {
          const stmt = db.prepare(query)
          if (isReader) return { success: true, results: stmt.all().map(normRow) }
          const r = stmt.run()
          return { success: true, results: [], meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }
        },
        all: async () => ({ results: db.prepare(query).all().map(normRow) }),
        first: async () => normRow(db.prepare(query).get()) ?? null,
      }
    },
  } as unknown as D1Database
}

async function main() {
const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const db = new DatabaseSync(':memory:')
for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
  db.exec(readFileSync(join(migrationsDir, file), 'utf8'))
}
db.exec(\`
  INSERT INTO "user"(authId, email, emailVerified, isActive, otpSecret)
  VALUES ('owner-a', 'owner-a@example.test', 1, 1, ''),
         ('owner-b', 'owner-b@example.test', 1, 1, '');
  INSERT INTO app(name, type, clientId, secret, redirectUris, isActive)
  VALUES ('Orch Web', 'spa', '\${orchWebClientId}', '', '\${orchOrigin}/auth/callback', 1),
         ('Loom Desktop', 'spa', '\${loomClientId}', '', 'http://127.0.0.1:8765/v1/naccount/callback', 1),
         ('Orch S2S', 's2s', '\${orchS2sClientId}', '\${orchS2sSecret}', '', 1);
  INSERT INTO app_scope(appId, scopeId)
    SELECT a.id, s.id FROM app a CROSS JOIN scope s
    WHERE (a.clientId = '\${orchWebClientId}' AND s.name IN ('openid', 'profile'))
       OR (a.clientId = '\${loomClientId}' AND s.name IN ('openid', 'profile', 'offline_access', 'loom.bind'))
       OR (a.clientId = '\${orchS2sClientId}' AND s.name IN ('loom.enroll.consume', 'loom.binding.status'));
  INSERT INTO user_app_consent(userId, appId, scopes)
    SELECT u.id, a.id, '["openid","profile","offline_access","loom.bind"]'
    FROM "user" u CROSS JOIN app a WHERE a.clientId = '\${loomClientId}';
  INSERT INTO user_app_consent(userId, appId, scopes)
    SELECT u.id, a.id, '["openid","profile"]'
    FROM "user" u CROSS JOIN app a WHERE a.clientId = '\${orchWebClientId}';
\`)

const kvStore = new Map<string, string>()
const env = {
  ...process.env,
  DB: wrapD1(db),
  AUTH_SERVER_URL: authOrigin,
  NACCOUNT_LOOM_CLIENT_ID: loomClientId,
  NACCOUNT_ORCH_CLIENT_ID: orchS2sClientId,
  NACCOUNT_ORCH_ORIGIN: orchOrigin,
  NACCOUNT_ALLOW_LOOPBACK_LOOM: '1',
  ENABLE_USER_APP_CONSENT: true,
  ENABLE_SIGN_IN_LOG: false,
  ENABLE_USER_ATTRIBUTE: false,
  AUTH_CODE_VERIFIER_THRESHOLD: 5,
  SPA_ACCESS_TOKEN_EXPIRES_IN: 1800,
  S2S_ACCESS_TOKEN_EXPIRES_IN: 300,
  SPA_REFRESH_TOKEN_EXPIRES_IN: 86400,
  ID_TOKEN_EXPIRES_IN: 1800,
  AUTHORIZATION_CODE_EXPIRES_IN: 300,
  PG_CONNECTION_STRING: '',
  KV: {
    get: async (key: string) => {
      if (key === adapterConfig.BaseKVKey.JwtPublicSecret) return rsa.publicKey
      if (key === adapterConfig.BaseKVKey.JwtPrivateSecret) return rsa.privateKey
      if (key === adapterConfig.BaseKVKey.SessionSecret) return 'a'.repeat(32)
      return kvStore.get(key) ?? null
    },
    put: async (key: string, value: string) => { kvStore.set(key, value) },
    delete: async (key: string) => { kvStore.delete(key) },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...kvStore.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
    }),
  },
} as unknown as typeConfig.Bindings

async function issueRealPkceRedirect(u: URL, subject: string) {
  const clientId = u.searchParams.get('client_id') ?? ''
  const redirectUri = u.searchParams.get('redirect_uri') ?? ''
  const state = u.searchParams.get('state') ?? ''
  const codeChallenge = u.searchParams.get('code_challenge') ?? ''
  const codeChallengeMethod = u.searchParams.get('code_challenge_method') ?? ''
  const scopeRaw = u.searchParams.get('scope') ?? ''
  const user = await userModel.getByAuthId(env.DB, subject)
  const oauthApp = await appModel.getByClientId(env.DB, clientId)
  if (!user || !oauthApp || codeChallengeMethod !== 'S256' || !codeChallenge || !state) return null
  const rawUris = Array.isArray(oauthApp.redirectUris) ? oauthApp.redirectUris : String(oauthApp.redirectUris).split(',')
  const allowedUris = rawUris.map((s) => s.trim()).filter(Boolean)
  if (!allowedUris.includes(redirectUri)) return null
  const code = randomBytes(24).toString('base64url')
  await kvService.storeAuthCode(env.KV, code, {
    appId: oauthApp.id,
    appName: oauthApp.name,
    user,
    isFullyAuthorized: true,
    isSecured: true,
    request: {
      clientId,
      redirectUri,
      responseType: 'code',
      state,
      codeChallenge,
      codeChallengeMethod: 's256',
      scopes: scopeRaw.split(' ').filter(Boolean),
      locale: 'zh',
      policy: 'sign_in_or_sign_up',
    } as any,
  }, 300)
  const cb = new URL(redirectUri)
  cb.search = new URLSearchParams({ code, state }).toString()
  return cb.href
}

const server = createServer(async (req, res) => {
  try {
    const rawUrl = new URL(req.url ?? '/', authOrigin)
    if (rawUrl.pathname === '/__test/register-loom-callback' && req.method === 'POST') {
      if (req.headers['x-test-secret'] !== harnessSecret) { res.writeHead(403); return res.end() }
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const { callbackUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const row = db.prepare('SELECT redirectUris FROM app WHERE clientId = ?').get(loomClientId) as { redirectUris: string }
      const next = [...new Set([...row.redirectUris.split(',').filter(Boolean), callbackUrl])].join(',')
      db.prepare('UPDATE app SET redirectUris = ? WHERE clientId = ?').run(next, loomClientId)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    // Loopback test-only interactive login shim feeding real melody-auth PKCE AuthCode KV + /oauth2/v1/token!
    if ((rawUrl.pathname === '/login' || rawUrl.pathname === '/oauth2/v1/authorize') && req.method === 'GET') {
      const subject = rawUrl.searchParams.get('subject') ?? (
        req.headers['x-test-secret'] === harnessSecret ? String(req.headers['x-test-subject'] ?? '') : ''
      )
      if (subject) {
        const location = await issueRealPkceRedirect(rawUrl, subject)
        if (!location) { console.error('PKCE_REJECTED', rawUrl.href); res.writeHead(400); return res.end('invalid pkce request') }
        res.writeHead(303, { Location: location })
        return res.end()
      }
    }
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const item of v) headers.append(k, item)
      else if (v !== undefined) headers.set(k, v)
    }
    const response = await app.fetch(new Request(rawUrl.href, {
      method: req.method ?? 'GET',
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
    }), env)
    res.statusCode = response.status
    response.headers.forEach((v, k) => res.setHeader(k, v))
    const arrayBuf = await response.arrayBuffer()
    res.end(Buffer.from(arrayBuf))
  } catch (err) {
    console.error('NACCOUNT_ERR', err)
    res.statusCode = 500
    res.end(String(err))
  }
})

server.listen(${authPort}, '127.0.0.1', () => {
  process.stdout.write('READY\\n')
})
}
main().catch((err) => { console.error(err); process.exit(1); })
`,'utf8');

const children=[];
let worker,proxyServer,naccountStderr='';

async function spawnLoomDaemon(profileDir,hostName='loom-three-repo-host') {
  mkdirSync(profileDir,{recursive:true});
  const exe=join(profileDir,'loom-daemon.exe');
  if(!existsSync(exe)) copyFileSync(loomExeSource,exe);
  const daemonPort=await reserveLoopbackPort();
  const callbackOrigin=`http://127.0.0.1:${daemonPort}`;
  const adminToken=randomBytes(32).toString('hex');
  const regRes=await fetch(`${authOrigin}/__test/register-loom-callback`,{
    method:'POST',
    headers:{'Content-Type':'application/json','X-Test-Secret':harnessSecret},
    body:JSON.stringify({callbackUrl:`${callbackOrigin}/v1/naccount/callback`}),
  });
  assert.equal(regRes.status,200);

  const manifestDir=join(profileDir,`manifest-${randomUUID()}`);
  mkdirSync(manifestDir,{recursive:true});
  const env={
    SystemRoot:process.env.SystemRoot,
    WINDIR:process.env.SystemRoot,
    PATH:join(process.env.SystemRoot,'System32'),
    COMPUTERNAME:hostName,
    USERPROFILE:profileDir,
    HOME:profileDir,
    APPDATA:profileDir,
    LOCALAPPDATA:profileDir,
    TEMP:profileDir,
    TMP:profileDir,
    LOOM_DAEMON_HOST:'127.0.0.1',
    LOOM_DAEMON_PORT:String(daemonPort),
    LOOM_DAEMON_TOKEN:adminToken,
    LOOM_CONTROL_PLANE_ROOT:join(profileDir,'control'),
    LOOM_CONFIGURATION_ROOT:join(profileDir,'config'),
    LOOM_RUN_STORE_PATH:join(profileDir,'runs.sqlite3'),
    LOOM_NACCOUNT_CLIENT_ID:loomClientId,
    LOOM_TEST_NACCOUNT_ISSUER:authOrigin,
    LOOM_TEST_NACCOUNT_CALLBACK_ORIGIN:callbackOrigin,
  };
  const child=spawn(exe,['--manifest-dir',manifestDir],{cwd:profileDir,env,stdio:'ignore',windowsHide:true});
  children.push(child);
  const closed=new Promise(resolve=>child.once('close',resolve));
  const manifestPath=join(manifestDir,'loom.json');
  for(let i=0;i<200 && !existsSync(manifestPath);i++) {
    if(child.exitCode!==null) throw Error(`loom-daemon exited early with ${child.exitCode}`);
    await delay(50);
  }
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  assert.equal(manifest.transport.baseUrl,callbackOrigin);

  const call=async(path,{method='GET',body,headers={}}={})=>{
    const res=await fetch(`${callbackOrigin}${path}`,{
      method,
      redirect:'manual',
      headers:{
        Authorization:`Bearer ${adminToken}`,
        ...(body!==undefined?{'Content-Type':'application/json'}:{}),
        ...headers,
      },
      body:body===undefined?undefined:JSON.stringify(body),
      signal:AbortSignal.timeout(15000),
    });
    const text=await res.text();
    let json=null;
    try {json=text?JSON.parse(text):null;} catch {}
    return {status:res.status,json,text};
  };

  const stop=async()=>{
    if(child.exitCode===null) child.kill();
    await closed;
  };

  return {origin:callbackOrigin,adminToken,call,stop};
}

async function signInLoomViaRealNaccount(daemon,subject) {
  const started=await daemon.call('/v1/naccount/start',{method:'POST',body:{loomBind:true}});
  assert.equal(started.status,200,started.text);
  assert.equal(started.json.status,'pending');
  const authUrl=new URL(started.json.authorizationUrl);
  assert.equal(authUrl.origin,authOrigin);
  assert.ok(authUrl.searchParams.get('scope').split(' ').includes('loom.bind'));

  const approve=await fetch(authUrl.href,{
    redirect:'manual',
    headers:{'X-Test-Secret':harnessSecret,'X-Test-Subject':subject},
  });
  assert.equal(approve.status,303);
  const cbUrl=new URL(approve.headers.get('location'));
  assert.equal(cbUrl.origin,daemon.origin);

  const cbRes=await fetch(cbUrl.href,{redirect:'manual'});
  assert.equal(cbRes.status,200);
  const status=await daemon.call('/v1/naccount/status',{method:'POST',body:{}});
  assert.equal(status.status,200);
  assert.equal(status.json.status,'signed_in');
  assert.equal(status.json.principal,subject);
}

try {
  // 1. Start real NAccount (`melody-auth`) server.
  const naccountChild=spawn(process.execPath,[tsxCli,'--tsconfig',join(naccountServerDir,'tsconfig.json'),naccountEntry],{
    cwd:naccountServerDir,
    stdio:['ignore','pipe','pipe'],
    windowsHide:true,
  });
  children.push(naccountChild);
  naccountChild.stderr.on('data',d=>{naccountStderr+=d.toString();});
  await new Promise((resolve,reject)=>{
    let buf='';
    naccountChild.stdout.on('data',d=>{
      buf+=d.toString();
      if(buf.includes('READY')) resolve();
    });
    naccountChild.once('exit',code=>reject(Error(`NAccount exited (${code}): ${naccountStderr}`)));
  });

  const oidcCheck=await fetch(`${authOrigin}/.well-known/openid-configuration`);
  assert.equal(oidcCheck.status,200);
  assert.equal((await oidcCheck.json()).issuer,authOrigin);

  // 2. Start fault-injectable loopback TCP/HTTP pass-through in front of real Orchestrator `workerd`.
  let dropNextPublishAck=false;
  let publishForwardCount=0;
  let receiptForwardCount=0;
  proxyServer=createServer((req,res)=>{
    const isPublish=req.method==='PUT' && req.url?.endsWith('/publish');
    const isReceipt=req.method==='POST' && req.url?.endsWith('/receipt');
    if(isPublish) publishForwardCount++;
    if(isReceipt) receiptForwardCount++;
    const shouldDropAck=isPublish && dropNextPublishAck;
    if(shouldDropAck) dropNextPublishAck=false;

    const upstream=httpRequest({
      hostname:'127.0.0.1',
      port:workerdPort,
      method:req.method,
      path:req.url,
      headers:req.headers,
    },upRes=>{
      if(shouldDropAck) {
        // Drain upstream response so workerd's SQLite commit completes cleanly, then sever client socket!
        upRes.resume();
        upRes.once('end',()=>{res.socket?.destroy();});
        return;
      }
      res.writeHead(upRes.statusCode??502,upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error',()=>{res.socket?.destroy();});
    req.pipe(upstream);
  });
  await new Promise((ok,no)=>proxyServer.once('error',no).listen(orchPublicPort,'127.0.0.1',ok));

  // 3. Start real Orchestrator `workerd` with live S2S binding status verification + receipt preview enabled!
  const cfg=workerConfig(orchRoot,{
    workerName:'orch-three-repo-smoke',
    snapshotsBucket:'orch-three-repo-smoke',
    naccountClientId:orchWebClientId,
  });
  const workerDir=mkdtempSync(join(home,'orch-worker-'));
  const wranglerConfigPath=join(workerDir,'wrangler.json');
  cfg.vars={
    ...cfg.vars,
    ORCH_APP_ORIGIN:orchOrigin,
    NACCOUNT_TEST_ISSUER:authOrigin,
    ORCH_TEST_CATALOG_RECEIPTS:'1',
    NACCOUNT_ORCH_BINDING_STATUS:'1',
  };
  cfg.dev={ip:'127.0.0.1',port:workerdPort};
  writeFileSync(wranglerConfigPath,JSON.stringify(cfg));

  worker=await unstable_dev(cfg.main,{
    config:wranglerConfigPath,
    local:true,
    ip:'127.0.0.1',
    port:workerdPort,
    inspectorPort:0,
    persist:true,
    persistTo:join(workerDir,'state'),
    vars:{
      ...cfg.vars,
      NACCOUNT_ORCH_CLIENT_ID:orchS2sClientId,
      NACCOUNT_ORCH_CLIENT_SECRET:orchS2sSecret,
      ORCH_MASTER_SECRET:randomBytes(32).toString('base64url'),
      ORCH_ADMIN_TOKEN:'unused-legacy-token',
    },
    logLevel:'error',
    experimental:{watch:false,disableDevRegistry:true,disableExperimentalWarning:true},
  });
  const health=await fetch(`${orchOrigin}/v1/health`,{signal:AbortSignal.timeout(60000)});
  assert.equal(health.status,200);
  assert.equal((await health.json()).login_configured,true);

  // 4. Sign in User A and User B on Orchestrator Browser BFF via real NAccount OAuth + userinfo!
  const browserA=new LocalUser(orchOrigin);
  const browserB=new LocalUser(orchOrigin);
  await browserA.login('owner-a');
  await browserB.login('owner-b');
  assert.notEqual(browserA.account.workspace,browserB.account.workspace);

  // 5. Seed an unshared LAN peer into User A's Loom profile BEFORE starting `loom-daemon.exe` #1.
  const profileA=join(home,'loom-profile-a');
  mkdirSync(join(profileA,'control','settings'),{recursive:true});
  writeFileSync(join(profileA,'control','settings','devices.json'),JSON.stringify({
    devices:[{
      id:'device-lan-foreign',
      name:'Unshared Office PC',
      kind:'computer',
      address:'192.168.50.88:9100',
      approval:'approved',
      createdAt:1000,
      lastSeenAt:2000,
      isLocal:false,
      enabled:true,
      otterConnected:true,
      sessionEpoch:1,
    }],
  }));

  let loomA=await spawnLoomDaemon(profileA,'studio-host-a');
  await signInLoomViaRealNaccount(loomA,'owner-a');

  // Verify local `/v1/devices/hierarchy` has BOTH local host AND the LAN peer (with LAN IP).
  const localHierarchy=await loomA.call('/v1/devices/hierarchy');
  assert.equal(localHierarchy.status,200);
  assert.equal(localHierarchy.json.hosts.length,2);

  // 6. Auto-enroll User A's Loom (`bind -> grant -> POST /v1/loom/enroll` -> real NAccount S2S `consume`)!
  const enrolledA=await loomA.call('/v1/orch-uplink/enroll',{
    method:'POST',
    body:{audience:orchOrigin,label:'Studio Loom A'},
  });
  assert.equal(enrolledA.status,200,enrolledA.text);
  assert.equal(enrolledA.json.status,'enrolled');
  assert.equal(enrolledA.json.workspace,browserA.account.workspace);
  assert.equal(enrolledA.json.bindingVersion,1);
  assert.equal(enrolledA.json.enrollmentGeneration,1);
  const loomIdA=enrolledA.json.loomId;

  // Enable catalog access for generation 1 in User A's Orchestrator console (triggers live S2S status check!).
  const enableRes=await browserA.call(`/v1/looms/${loomIdA}/access/1`,{method:'PUT',body:{}});
  assert.equal(enableRes.status,200);

  // 7. Inject a dropped HTTP ACK on revision 1 `publish`, KILL `loom-daemon.exe`, and restart a new process!
  dropNextPublishAck=true;
  const droppedPublish=await loomA.call('/v1/orch-uplink/publish',{method:'POST',body:{}});
  assert.equal(droppedPublish.status,503,droppedPublish.text);
  assert.equal(droppedPublish.json?.error?.code,'orch_uplink_transport_unconfirmed');
  assert.equal(publishForwardCount,1);

  const statusBeforeRestart=await loomA.call('/v1/orch-uplink/status');
  assert.equal(statusBeforeRestart.json.pendingRevision,1);
  assert.equal(statusBeforeRestart.json.lastConfirmedRevision,0);

  await loomA.stop();
  loomA=await spawnLoomDaemon(profileA,'studio-host-a');

  // Reconcile on the restarted `loom-daemon.exe`: must recover via `/receipt` WITHOUT resending `PUT .../publish`!
  const reconciled=await loomA.call('/v1/orch-uplink/reconcile',{method:'POST',body:{}});
  assert.equal(reconciled.status,200,reconciled.text);
  assert.deepEqual(reconciled.json,{
    status:'confirmed',
    catalogRevision:1,
    recoveredViaReceipt:true,
    resentPublish:false,
  });
  assert.equal(publishForwardCount,1,'must not resend PUT /publish when /receipt confirms commit');
  assert.equal(receiptForwardCount,1);

  // 8. Verify Browser AND MCP `looms_list` on Orchestrator see ONLY `device-000-local` (LAN peer & IP stripped!).
  const resourcesRes=await browserA.call(`/v1/looms/${loomIdA}/resources`);
  assert.equal(resourcesRes.status,200);
  const resourcesA=await resourcesRes.json();
  assert.equal(resourcesA.catalogState,'valid');
  assert.equal(resourcesA.catalogRevision,1);
  assert.equal(resourcesA.canExecute,false);
  assert.deepEqual(resourcesA.hosts.map(h=>h.hostId),['device-000-local']);
  assert.equal(Object.hasOwn(resourcesA.hosts[0],'address'),false);
  assert.equal(JSON.stringify(resourcesA).includes('192.168.50.88'),false);

  const {mcp_token:mcpTokenA}=await (await browserA.call('/v1/mcp/tokens',{
    method:'POST',
    body:{label:'three-repo-mcp',scopes:['nodes_read'],ttl_secs:600},
  })).json();
  const readMcpA=async()=>{
    const r=await fetch(`${orchOrigin}/w/${browserA.account.workspace}/mcp`,{
      method:'POST',
      headers:{Authorization:`Bearer ${mcpTokenA}`,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'looms_list',arguments:{}}}),
    });
    assert.equal(r.status,200);
    const body=await r.json();
    return JSON.parse(body.result.content[0].text);
  };
  const mcpInitial=await readMcpA();
  assert.equal(mcpInitial.length,1);
  assert.equal(mcpInitial[0].loomId,loomIdA);
  assert.equal(mcpInitial[0].catalogState,'valid');
  assert.deepEqual(mcpInitial[0].hosts.map(h=>h.hostId),['device-000-local']);

  // 9. Enroll User B's separate `loom-daemon.exe` and verify strict tenant isolation!
  const profileB=join(home,'loom-profile-b');
  const loomB=await spawnLoomDaemon(profileB,'studio-host-b');
  await signInLoomViaRealNaccount(loomB,'owner-b');
  const enrolledB=await loomB.call('/v1/orch-uplink/enroll',{
    method:'POST',
    body:{audience:orchOrigin,label:'Studio Loom B'},
  });
  assert.equal(enrolledB.status,200,enrolledB.text);
  const loomIdB=enrolledB.json.loomId;
  assert.notEqual(loomIdB,loomIdA);
  assert.equal(enrolledB.json.workspace,browserB.account.workspace);
  assert.equal((await browserB.call(`/v1/looms/${loomIdB}/access/1`,{method:'PUT',body:{}})).status,200);
  assert.equal((await loomB.call('/v1/orch-uplink/publish',{method:'POST',body:{}})).status,200);
  assert.equal((await browserB.call(`/v1/looms/${loomIdA}/resources`)).status,404);

  // 10. Revoke User A's binding directly in NAccount (`DELETE /api/loom/v1/bindings/:loomIdA`)!
  // Obtain a fresh user token for owner-a via PKCE on NAccount, or revoke through NAccount's real API:
  // Even better: let's mint a real PKCE `loom.bind` token for `owner-a` against NAccount and call `DELETE /api/loom/v1/bindings/${loomIdA}`!
  const verifier=randomBytes(32).toString('base64url');
  const {createHash}=await import('node:crypto');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const stateNonce=randomBytes(24).toString('base64url');
  const revokeCallback=`${loomA.origin}/v1/naccount/callback`;
  const authzUrl=new URL('/oauth2/v1/authorize',authOrigin);
  authzUrl.search=new URLSearchParams({
    client_id:loomClientId,
    redirect_uri:revokeCallback,
    response_type:'code',
    scope:'openid profile loom.bind',
    state:stateNonce,
    code_challenge:challenge,
    code_challenge_method:'S256',
  }).toString();
  const codeRedirect=await fetch(authzUrl.href,{
    redirect:'manual',
    headers:{'X-Test-Secret':harnessSecret,'X-Test-Subject':'owner-a'},
  });
  assert.equal(codeRedirect.status,303);
  const authCode=new URL(codeRedirect.headers.get('location')).searchParams.get('code');
  const tokRes=await fetch(`${authOrigin}/oauth2/v1/token`,{
    method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({
      grant_type:'authorization_code',
      client_id:loomClientId,
      code:authCode,
      redirect_uri:revokeCallback,
      code_verifier:verifier,
    }),
  });
  assert.equal(tokRes.status,200);
  const {access_token:ownerABearer}=await tokRes.json();

  const delRes=await fetch(`${authOrigin}/api/loom/v1/bindings/${loomIdA}`,{
    method:'DELETE',
    headers:{Authorization:`Bearer ${ownerABearer}`},
  });
  assert.equal(delRes.status,200);
  const delBody=await delRes.json();
  assert.equal(delBody.loomId,loomIdA);
  assert.equal(delBody.status,'revoked');
  assert.equal(delBody.bindingVersion,2);
  assert.equal(typeof delBody.revokedAt,'number');

  // 11. Verify Orchestrator immediately enforces NAccount revocation across MCP, Browser & Loom publish!
  // Check MCP first (before Loom even attempts another publish!) to prove read-side live S2S reconciliation!
  assert.deepEqual(await readMcpA(),[]);
  assert.deepEqual((await (await browserA.call('/v1/looms')).json()).looms,[]);
  assert.equal((await browserA.call(`/v1/looms/${loomIdA}/resources`)).status,404);

  // Late publish from Loom A is rejected (403) and halts Loom A's uplink outbox!
  const latePublish=await loomA.call('/v1/orch-uplink/publish',{method:'POST',body:{}});
  assert.equal(latePublish.status,403,latePublish.text);
  assert.equal(latePublish.json?.error?.code,'orch_uplink_revoked_or_denied');
  const haltedStatus=await loomA.call('/v1/orch-uplink/status');
  assert.equal(haltedStatus.json.status,'halted');
  assert.equal(haltedStatus.json.pendingRevision,null);

  // Meanwhile User B's Loom in Workspace B remains completely active and valid!
  const resB=await (await browserB.call(`/v1/looms/${loomIdB}/resources`)).json();
  assert.equal(resB.catalogState,'valid');
  assert.equal(resB.loomId,loomIdB);

  await loomA.stop();
  await loomB.stop();
  console.log('PASS three-repo smoke: real loom-daemon.exe <-> real NAccount (melody-auth SQLite 0001..0056) <-> real Orchestrator workerd (AccountHub + MCP + S2S revocation tombstone)');
} catch(e) {
  if(naccountStderr) console.error('--- NAccount stderr ---\n'+naccountStderr);
  throw e;
} finally {
  for(const c of children) {
    try {if(c.exitCode===null) c.kill();} catch {}
  }
  try {await worker?.stop();} catch {}
  try {if(proxyServer) await new Promise(done=>proxyServer.close(done));} catch {}
  await delay(150);
  try {rmSync(naccountTempDir,{recursive:true,force:true});} catch {}
  try {rmSync(home,{recursive:true,force:true});} catch {}
}
