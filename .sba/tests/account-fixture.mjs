// Disposable localhost issuer with two synthetic subjects. Never shipped with
// the Worker and never accepts passwords or redirects outside the preview.
import {createServer} from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,rmSync} from 'node:fs';
import {join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {unstable_dev} from 'wrangler';
import {workerConfig} from '../worker-package.mjs';
import {stageCloudAssets} from '../cloud-assets.mjs';
import {enrollmentFixture} from './loom-enrollment-fixture.mjs';

const token=()=>randomBytes(32).toString('base64url');
export const root=fileURLToPath(new URL('../../',import.meta.url));
const listen=async(server,port)=>{await new Promise((ok,no)=>server.once('error',no).listen(port,'127.0.0.1',ok)); return server.address().port;};
export async function localFixture(port,{dryRun,catalogReceipts=false,localhost=false,clientId='orch-loopback-fixture',releaseId,rehearsal=false,cloudNode=false}={}) {
  const codes=new Map(), tokens=new Map(), origin=`http://${localhost?'localhost':'127.0.0.1'}:${port}`;
  const enrollment=enrollmentFixture(origin);
  const cfg=workerConfig(root,{workerName:'orch-account-local',snapshotsBucket:'orch-account-local',naccountClientId:clientId},releaseId);
  const issuer=createServer(async(req,res)=>{
    try {
      const u=new URL(req.url,issuerOrigin), q=u.searchParams;
      if(req.headers.host!==new URL(issuerOrigin).host) throw Error();
      if(await enrollment.consume(req,res,u)) return;
      if(u.pathname==='/login' && q.get('redirect_uri')===origin+'/auth/callback' &&
          q.get('client_id')===cfg.vars.NACCOUNT_CLIENT_ID && q.get('code_challenge_method')==='S256' &&
          ['openid profile','openid profile offline_access'].includes(q.get('scope')) && q.get('response_type')==='code') {
        if(!q.has('subject')) {
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer',
            'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"});
          const link=sub=>{u.searchParams.set('subject',sub);return u.search.replaceAll('&','&amp;').replaceAll('"','&quot;');};
          return res.end(`<meta charset="UTF-8"><meta name="viewport" content="width=device-width"><style>body{background:#080b10;color:#ecf1f6;font:17px system-ui;max-width:32em;margin:12vh auto;padding:22px}a{display:inline-block;background:#b1f598;color:#172519;padding:12px 18px;margin:8px;text-decoration:none}</style><h1>本地账号隔离演示</h1><p>这是模拟登录，不连接真实 NAccount，也不需要密码。选择身份后返回各自的任务收件箱。</p><a href="${link('A')}">演示账号 A</a><a href="${link('B')}">演示账号 B</a>`);
        }
        const sub=q.get('subject'); if(!['A','B'].includes(sub)) throw Error();
        const code=token(); codes.set(code,{challenge:q.get('code_challenge'),sub,until:Date.now()+60000});
        const cb=new URL(q.get('redirect_uri')); cb.search=new URLSearchParams({code,state:q.get('state')});
        res.writeHead(303,{Location:cb.href});return res.end();
      }
      if(u.pathname==='/oauth2/v1/token' && req.method==='POST') {
        const data=new URLSearchParams(await new Response(req).text());
        if(enrollment.token(data,req,res)) return;
        const tx=codes.get(data.get('code'));
        codes.delete(data.get('code'));
        if(!tx || tx.until<Date.now() || data.get('grant_type')!=='authorization_code' ||
            data.get('client_id')!==cfg.vars.NACCOUNT_CLIENT_ID || data.get('redirect_uri')!==origin+'/auth/callback' ||
            tx.challenge!==createHash('sha256').update(data.get('code_verifier')).digest('base64url')) throw Error();
        const access_token=token();tokens.set(access_token,tx.sub);
        res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({access_token,expires_in:1800,token_type:'Bearer'}));
      }
      const access=req.headers.authorization?.slice(7), sub=tokens.get(access);
      if(u.pathname==='/oauth2/v1/userinfo' && sub) {
        res.setHeader('Content-Type','application/json');
        return res.end(JSON.stringify({sub,authId:sub,nickname:`演示账号 ${sub}`}));
      }
      if(u.pathname==='/api/orch/v1/directory' && sub) {
        res.setHeader('Content-Type','application/json');
        return res.end(JSON.stringify({protocol:'naccount.directory.v1',issuer:issuerOrigin,sub,checkedAtMs:Date.now(),apps:[],looms:[]}));
      }
    } catch { /* Return a generic fixture error; do not log credentials. */ }
    res.writeHead(400);res.end('invalid local fixture request');
  });
  const issuerOrigin=`http://127.0.0.1:${await listen(issuer,0)}`;
  enrollment.setIssuer(issuerOrigin);
  const tempBase=join(root,'target','account-fixtures');
  mkdirSync(tempBase,{recursive:true});
  const tempRoot=realpathSync(tempBase),repo=realpathSync(root);
  if(!tempRoot.startsWith(repo+sep)) throw Error('unsafe fixture temp root');
  const dir=mkdtempSync(join(tempRoot,'orch-account-preview-')),file=join(dir,'wrangler.json');
  cfg.vars={...cfg.vars,ORCH_APP_ORIGIN:origin,NACCOUNT_TEST_ISSUER:issuerOrigin};
  if(cloudNode) stageCloudAssets(cfg,root,dir,join(root,'target/x86_64-unknown-linux-gnu/release/orch-node'));
  if(catalogReceipts) cfg.vars.ORCH_TEST_CATALOG_RECEIPTS='1';
  cfg.dev={ip:'127.0.0.1',port}; writeFileSync(file,JSON.stringify(cfg));
  const master=token();
  let worker;
  const stop=async()=>{
    await worker?.stop();
    worker=undefined;
    if(realpathSync(dir)!==dir || !dir.startsWith(tempRoot+sep)) throw Error('unsafe fixture path');
    return dir;
  };
  const start=async slot=>{
    const normal=['source','reopen','legacy','legacy-wrong-key','legacy-wrong-workspace','normal-wrong-key','normal-wrong-workspace'];
    const strict=['restored','wrong-key','wrong-workspace','legacy-unverified','empty','missing-tasks','missing-reviews','missing-acl','missing-clients',
      'missing-submissions','missing-key','missing-workflows','missing-graph','missing-step','missing-edge','orphan','interrupted-dag',
      'missing-task-target','missing-valid-key','missing-valid-workflow-key'];
    if(worker || ![...normal,...strict].includes(slot))
      throw Error('invalid rehearsal state');
    const persistTo=join(dir,slot);
    if(rehearsal) {
      if(slot==='source') mkdirSync(persistTo);
      if(realpathSync(persistTo)!==persistTo) throw Error('unsafe persistence directory');
    }
    worker=await unstable_dev(cfg.main,{config:file,local:true,ip:'127.0.0.1',port,inspectorPort:0,
      ...(rehearsal?{persist:true,persistTo}:{persist:false}),
      vars:{...cfg.vars,...enrollment.credentials,...(strict.includes(slot)?{ORCH_RESTORE_POLICY:'bound-only'}:{}),
        ORCH_MASTER_SECRET:slot.endsWith('wrong-key')?token():master,
        ORCH_ADMIN_TOKEN:'unused-legacy-fixture-token'},
      logLevel:'error',experimental:{watch:false,disableDevRegistry:true,disableExperimentalWarning:true}});
    if(worker.port!==port) throw Error('preview port already in use');
    // unstable_dev can publish its port before the first WASM isolate is
    // ready. Do not spend the business request deadline on cold startup,
    // retry an OAuth POST, or open a workspace as a readiness probe.
    const health=await fetch(origin+'/v1/health',{redirect:'error',signal:AbortSignal.timeout(60000)});
    const status=await health.json();
    if(health.status!==200 || status.status!=='ok' || status.auth!=='naccount' || status.edition!=='cloudflare_edge')
      throw Error('account preview failed readiness check');
  };
  const close=async()=>{
    try{await stop();}finally{
      await new Promise(done=>issuer.close(done));
    }
    rmSync(dir,{recursive:true,force:true});
  };
  try {
    dryRun?.(file,dir);
    await start('source');
    return {origin,issuerOrigin,enrollment,dir,close,...(rehearsal?{stop,start}:{})};
  } catch(e){await close();throw e;}
}

export class LocalUser {
  constructor(origin) {this.origin=origin;this.jar=new Map();}
  async call(path,{method='GET',body,headers={}}={}) {
    const res=await fetch(this.origin+path,{method,headers:{Origin:this.origin,
      Cookie:[...this.jar].map(([k,v])=>`${k}=${v}`).join('; '),
      ...(this.account?{'X-Orch-Session':this.account.guard}:{}),...headers,
      ...(body && typeof body!=='string'?{'Content-Type':'application/json'}:{})},
      body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(15000)});
    for(const line of res.headers.getSetCookie()){
      const [k,v]=line.split(';')[0].split('=');
      if(v)this.jar.set(k,v);else this.jar.delete(k);
    }
    return res;
  }
  async login(sub) {
    const start=await this.call('/auth/login',{method:'POST'});
    if(start.status!==303) throw Error(`login start: ${start.status}`);
    const auth=new URL(start.headers.get('Location'));auth.searchParams.set('subject',sub);
    const cb=await fetch(auth,{redirect:'manual'}), loc=new URL(cb.headers.get('Location'));
    const finish=await this.call(loc.pathname+loc.search);
    if(finish.headers.get('Location')!=='/#inbox') throw Error(`local OAuth callback failed: ${finish.status} ${finish.headers.get('Location')}`);
    this.account=(await (await this.call('/auth/session')).json()).session;
    return this.account;
  }
}
