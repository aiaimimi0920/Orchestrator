import {cookie,digest,error,json,random,readCookie,redirect,redeem,validHandle} from './identity.mjs';
import {encryptSessionToken,NACCOUNT_STORE_TOKENS_URL} from './naccount-bridge.mjs';
import {cloudAssets} from './cloud-join.mjs';

// One object per random browser credential, not one global auth bottleneck.
// Transactional TAKE is atomic even for simultaneous callbacks. No upstream tokens
// or profile identifiers are persisted; the alarm deletes expired state.
export class BrowserGrant {
  constructor(ctx) { this.storage=ctx.storage; }
  async fetch(req) {
    const path=new URL(req.url).pathname;
    if (path==='/create') {
      const record=await req.json();
      await this.storage.transaction(async tx=>{
        if(await tx.get('grant')) throw Error('credential collision');
        await tx.put('grant',record);
        await tx.setAlarm(record.expires);
      });
      return json(true);
    }
    if (path==='/clear') { await this.storage.deleteAll(); return json(true); }
    // Unknown cookie lookups do not allocate a table or write any records.
    const record=path==='/take'?await this.storage.transaction(async tx=>{
      const found=await tx.get('grant'); if(found) await tx.delete('grant'); return found;
    }):await this.storage.get('grant');
    return json(record && record.expires>Date.now()?record.data:null);
  }
  async alarm() { await this.storage.deleteAll(); }
}

async function grant(env,kind,id,action,data) {
  if (!id) return null;
  const ns=env.BROWSER_GRANT, stub=ns.get(ns.idFromName(`${kind}:${id}`));
  const r=await stub.fetch(`https://grant.internal/${action}`,{method:'POST',
    ...(data?{body:JSON.stringify(data)}:{})});
  if (!r.ok) throw Error('grant storage unavailable');
  return r.json();
}
const realmCache=new WeakMap();
function realm(cfg) {
  let cached=realmCache.get(cfg);
  if(!cached) {
    cached=JSON.stringify([cfg.client,cfg.redirect,cfg.issuer]);
    realmCache.set(cfg,cached);
  }
  return cached;
}
export async function session(req,env,cfg) {
  const data=await grant(env,'session',readCookie(req,cfg,'session'),'read');
  return data?.realm===realm(cfg)?data:null;
}
const sameOrigin=(req,cfg)=>req.headers.get('Origin')===cfg.origin;

export async function authRoute(req,env,cfg) {
  const {pathname:path,searchParams:q}=new URL(req.url);
  const fail=()=>redirect('/?login=failed',[cookie(cfg,'flow','',0)]);
  if (path==='/auth/session' && req.method==='GET') {
    const s=await session(req,env,cfg);
    return json({mode:'naccount',configured:true,session:s?{workspace:s.workspace,label:s.label,guard:s.guard,
      ...(cloudAssets?{cloudLaunch:cloudAssets}:{})}:null});
  }
  if (path==='/auth/login' && req.method==='POST') {
    if (!sameOrigin(req,cfg)) return error('请从当前控制台发起登录。',403);
    const flow=random(), state=random(), verifier=random();
    await grant(env,'flow',flow,'create',{expires:Date.now()+600000,data:{realm:realm(cfg),state,verifier}});
    const url=new URL('/login',cfg.issuer);
    url.search=new URLSearchParams({client_id:cfg.client,redirect_uri:cfg.redirect,response_type:'code',
      scope:'openid profile offline_access',state,code_challenge:await digest(verifier),code_challenge_method:'S256'});
    return redirect(url.href,[cookie(cfg,'flow',flow,600)]);
  }
  if (path==='/auth/callback' && req.method==='GET') {
    const flow=await grant(env,'flow',readCookie(req,cfg,'flow'),'take');
    const state=q.get('state'), code=q.get('code');
    if (!flow || flow.realm!==realm(cfg) || q.getAll('state').length!==1 || !validHandle(state) ||
        flow.state!==state || q.has('error') || q.getAll('code').length!==1 || !code?.trim() || code.length>4096) return fail();
    let account;
    try { account=await redeem(cfg,code,flow.verifier); } catch(e) {
      const reason=['token_unavailable','userinfo_unavailable','token_rejected','userinfo_rejected'].includes(e.message)?e.message:'invalid_identity';
      return redirect(`/?login=${reason}`,[cookie(cfg,'flow','',0)]);
    }
    const sid=random(), oldSid=readCookie(req,cfg,'session'), targetId=env.ACCOUNT_HUB.idFromName(account.owner), workspace=targetId.toString();
    const vault=await encryptSessionToken(env.ORCH_MASTER_SECRET,workspace,account.sub,account.accessToken,account.expires);
    await Promise.all([
      oldSid && oldSid!==sid ? grant(env,'session',oldSid,'clear') : null,
      grant(env,'session',sid,'create',{expires:account.expires,
        data:{workspace,realm:realm(cfg),guard:random(),label:account.label,...(vault?{vault}:{})}}),
      account.sub && account.accessToken && account.refreshToken ? env.ACCOUNT_HUB.get(targetId).fetch(new Request(NACCOUNT_STORE_TOKENS_URL,{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({sub:account.sub,accessToken:account.accessToken,refreshToken:account.refreshToken,expiresAt:account.expires}),
      })).catch(()=>null) : null,
    ]);
    const ttl=Math.floor((account.expires-Date.now())/1000);
    if(ttl<=0) return fail();
    return redirect('/#inbox',[cookie(cfg,'flow','',0),cookie(cfg,'session',sid,ttl)]);
  }
  if (path==='/auth/logout' && req.method==='POST') {
    if (!sameOrigin(req,cfg)) return error('请求来源不匹配。',403);
    const s=await session(req,env,cfg);
    if (s && req.headers.get('X-Orch-Session')!==s.guard) return error('会话已更换。',403);
    await Promise.all([
      grant(env,'session',readCookie(req,cfg,'session'),'clear'),
      grant(env,'flow',readCookie(req,cfg,'flow'),'clear'),
    ]);
    const res=json({signedOut:true});
    for (const k of ['flow','session']) res.headers.append('Set-Cookie',cookie(cfg,k,'',0));
    return res;
  }
  return error('未知的登录请求。',404);
}
