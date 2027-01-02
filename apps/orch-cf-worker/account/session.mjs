import {cookie,digest,error,json,random,readCookie,redirect,redeem,validHandle} from './identity.mjs';
import {encryptSessionToken,NACCOUNT_STORE_TOKENS_URL} from './naccount-bridge.mjs';
import {cloudAssets} from './cloud-join.mjs';
import {applicationStore,cleanObjects} from './application-store.mjs';
import {trialCommand,trialAlarm} from './cloud-trial.mjs';

// One object per random browser credential, not one global auth bottleneck.
// Transactional TAKE is atomic even for simultaneous callbacks. No upstream tokens
// or profile identifiers are persisted; the alarm deletes expired state.
export class BrowserGrant {
  cursor=random();
  listeners=new Set();
  async signal(path,{cursor}) {
    if(path==='/publish') {
      this.cursor=random();
      for(const resolve of this.listeners) resolve();
    } else if(cursor===this.cursor) {
      if(this.listeners.size>=8) return json({busy:true});
      await new Promise(resolve=>{
        const finish=()=>{ clearTimeout(timer);this.listeners.delete(finish);resolve(); };
        const timer=setTimeout(finish,20000);
        this.listeners.add(finish);
      });
    }
    return json({cursor:this.cursor});
  }
  constructor(ctx,env) { this.storage=ctx.storage; this.bucket=env?.SNAPSHOT_BUCKET; this.env=env; }
  async fetch(req) {
    const path=new URL(req.url).pathname;
    if(path==='/publish' || path==='/watch') return this.signal(path,await req.json());
    if(path.startsWith('/application/')) return json(await applicationStore(this.storage,path.slice(13),await req.json()));
    if(path.startsWith('/trial/')) return json(await trialCommand(this.storage,path,await req.json()));
    if(path==='/retain-compute') {
      const {guard,realm,expires}=await req.json();
      return json(await this.storage.transaction(async tx=>{
        const row=await tx.get('grant'),now=Date.now();
        if(!row || !(row.expires>now) || row.data.guard!==guard || row.data.realm!==realm ||
            !Number.isSafeInteger(expires) || expires<=now || expires>now+2592000000) return null;
        // Never extend the browser login or retain its vault beyond the original alarm.
        row.computeUntil=Math.max(row.computeUntil||0,expires);
        await tx.put('grant',row);return row.computeUntil;
      }));
    }
    if(path.startsWith('/compute/')) {
      const input=await req.json();
      return json(await this.storage.transaction(async tx=>{
        const row=await tx.get('grant'),now=Date.now();
        if(path==='/compute/offer') {
          if(row || input.until<=now) return false;
          await tx.put('grant',{data:input,expires:input.until});
          await tx.setAlarm(input.until);return true;
        }
        if(!row || row.trial || row.expires<=now) return null;
        const s=row.data;
        if(path==='/compute/exchange') {
          if(s.used || s.realm!==input.realm || (s.lifecycle??null)!==(input.lifecycle??null) ||
              (s.rememberSecs||0)!==(input.rememberSecs||0) || (!!s.rememberSecs)!==!!input.refreshKey) return false;
          s.used=true;s.key=input.key;s.tasks=[];
          s.refreshKey=input.refreshKey||null;s.refreshExpires=s.rememberSecs?s.expires:0;s.refreshCount=0;s.accessKeys=[];
          s.expires=Math.min(Date.now()+3600000,s.expires);s.accessKeys.push({key:s.key,expires:s.expires});
          row.expires=s.refreshExpires||s.expires;await tx.setAlarm(row.expires);
        } else if(path==='/compute/refresh-check') {
          if(!s.used || s.realm!==input.realm || !s.refreshKey || s.refreshKey!==input.refreshKey ||
              !Number.isSafeInteger(s.refreshExpires) || s.refreshExpires<=now) return null;
          return s;
        } else if(path==='/compute/refresh') {
          if(!s.used || s.realm!==input.realm || !s.refreshKey || s.refreshKey!==input.refreshKey ||
              !Number.isSafeInteger(s.refreshExpires) || s.refreshExpires<=now || !validHandle(input.newKey)) return null;
          s.key=input.newKey;s.expires=Math.min(now+3600000,s.refreshExpires);
          s.accessKeys=(s.accessKeys||[]).filter(k=>k.expires>now);s.accessKeys.push({key:input.newKey,expires:s.expires});
          if(s.accessKeys.length>8) s.accessKeys=s.accessKeys.slice(-8);
          s.refreshCount=(s.refreshCount||0)+1;s.lastRefreshAt=now;
          row.expires=s.refreshExpires;await tx.setAlarm(row.expires);
          await tx.put('grant',row);return s;
        } else {
          if(!s.used || s.realm!==input.realm) return null;
          const access=s.accessKeys?.find(k=>k.key===input.key && k.expires>now) ??
            (s.key===input.key && s.expires>now?{expires:s.expires}:null);
          if(!access && !(path==='/compute/revoke' && s.refreshKey && s.refreshKey===input.key)) return null;
          if(path==='/compute/read') return {...s,expires:access.expires};
          if(path==='/compute/revoke') { s.key=null;s.refreshKey=null;s.refreshExpires=0;row.expires=now; }
          else if(path==='/compute/track' && s.tasks.length+(s.manualCount||0)+input.ids.length<=64) {
            // Existing workspaces never enter the CLI's approval allowlist.
            if(input.manual) s.manualCount=(s.manualCount||0)+input.ids.length;
            else s.tasks.push(...input.ids);
          }
          else return false;
        }
        await tx.put('grant',row);return s;
      }));
    }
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
    if(path==='/parent') return json(record && record.expires>Date.now()?record.data.workspace:null);
    if(path==='/compute-parent') return json(record?.computeUntil>Date.now()?record.data.workspace:null);
    return json(record && record.expires>Date.now()?record.data:null);
  }
  async alarm() {
    const blobs=await this.storage.get('blobs');
    if(blobs) return cleanObjects(this.storage,this.bucket,blobs);
    const row=await this.storage.get('grant');
    if(row?.trial && row.expires>Date.now()) return trialAlarm(this.storage,this.env,row);
    if(row?.computeUntil>Date.now()) {
      if(row.expires>Date.now()) return this.storage.setAlarm(row.expires);
      await this.storage.put('grant',{expires:0,computeUntil:row.computeUntil,data:{workspace:row.data.workspace}});
      return this.storage.setAlarm(row.computeUntil);
    }
    if(row?.expires>Date.now()) return this.storage.setAlarm(row.expires);
    await this.storage.deleteAll();
  }
}

export async function grant(env,kind,id,action,data) {
  if (!id) return null;
  const ns=env.BROWSER_GRANT, stub=ns.get(ns.idFromName(`${kind}:${id}`));
  const r=await stub.fetch(`https://grant.internal/${action}`,{method:'POST',
    ...(data?{body:JSON.stringify(data)}:{})});
  if (!r.ok) throw Error('grant storage unavailable');
  return r.json();
}
const realmCache=new WeakMap();
export function realm(cfg) {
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
        data:{workspace,expires:account.expires,realm:realm(cfg),guard:random(),label:account.label,...(vault?{vault}:{})}}),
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
