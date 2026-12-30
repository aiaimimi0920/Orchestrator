import {confirmedJson} from './bounded-body.mjs';

// Only trusted deployment configuration selects an issuer/origin. An HTTP
// issuer is available exclusively for an explicitly configured loopback app.
export const ISSUER = 'https://auth.aiaimimi.com';
const loopback = origin => /^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}$/.test(origin);
export const catalogPreview = cfg => cfg?.local===true && loopback(cfg.issuer);
export const receiptPreview = (cfg,env) => catalogPreview(cfg) && env.ORCH_TEST_CATALOG_RECEIPTS==='1';
export const bindingStatusEnabled = (cfg,env) => !!cfg && env?.NACCOUNT_ORCH_BINDING_STATUS==='1';
export const receiptEnabled = (cfg,env) => receiptPreview(cfg,env) ||
  (cfg?.local===false && cfg.issuer===ISSUER && bindingStatusEnabled(cfg,env));
const encoder = new TextEncoder();
export const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
export function decodeBase64(value,size,url=false) {
  if(typeof value!=='string' || !(url?/^[A-Za-z0-9_-]+$/:/^[A-Za-z0-9+/]+={0,2}$/).test(value)) return null;
  if(!url && value.length!==4*Math.ceil(size/3)) return null;
  try {
    const padded=url?value.replaceAll('-','+').replaceAll('_','/')+'='.repeat((4-value.length%4)%4):value;
    const text=atob(padded);
    if(text.length!==size) return null;
    const decoded=Uint8Array.from(text,c=>c.charCodeAt(0));
    return (url?base64url(decoded):btoa(text))===value?decoded:null;
  } catch {return null;}
}
const HEX_TABLE=Array.from({length:256},(_,i)=>i.toString(16).padStart(2,'0'));
export async function sha256Hex(bytes) {
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  let out='';
  for(let i=0;i<hash.length;i++) out+=HEX_TABLE[hash[i]];
  return out;
}
export const loomIdForKey=async rawKeyBytes=>'loom-'+await sha256Hex(rawKeyBytes);
export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export const digest = async value => base64url(await crypto.subtle.digest('SHA-256',encoder.encode(value)));
export const validHandle = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

const configCache = new WeakMap();
export function configuration(env) {
  if (!env || typeof env !== 'object') return null;
  const origin = env.ORCH_APP_ORIGIN, client = env.NACCOUNT_CLIENT_ID;
  const issuer = env.NACCOUNT_TEST_ISSUER ?? ISSUER;
  const secret = env.ORCH_MASTER_SECRET;
  const cached = configCache.get(env);
  if (cached && cached.origin === origin && cached.client === client && cached.issuer === issuer && cached.secret === secret)
    return cached.value;
  if (typeof origin !== 'string' || typeof client!=='string' || !/^[A-Za-z0-9_-]{1,160}$/.test(client)) return null;
  let url;
  try { url = new URL(origin); } catch { return null; }
  const local = loopback(origin);
  if (url.origin !== origin || (!local && url.protocol !== 'https:')) return null;
  if (issuer !== ISSUER && !(local && loopback(issuer))) return null;
  if (typeof secret !== 'string' || secret.trim().length < 12) return null;
  const value = Object.freeze({origin,client,issuer,local,redirect:`${origin}/auth/callback`});
  configCache.set(env, {origin,client,issuer,secret,value});
  return value;
}

export const authHeaders = {'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
  'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'};
export const json = (body, status=200) => Response.json(body,{status,headers:authHeaders});
export const error = (message,status) => json({error:message},status);
export function cookieName(cfg, kind) { return `${cfg.local?'':'__Host-'}orch_${kind}`; }
export function cookie(cfg,kind,value,ttl) {
  return `${cookieName(cfg,kind)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${cfg.local?'':'; Secure'}`;
}
export function readCookie(req,cfg,kind) {
  const raw=req.headers.get('Cookie');
  if(!raw) return null;
  const prefix=cookieName(cfg,kind)+'=';
  let found=null;
  for(const part of raw.split(';')) {
    const s=part.trim();
    if(s.startsWith(prefix)) {
      if(found!==null) return null;
      found=s.slice(prefix.length);
    }
  }
  return found!==null && validHandle(found)?found:null;
}
export function redirect(location,cookies=[]) {
  const headers=new Headers({...authHeaders,Location:location});
  for (const value of cookies) headers.append('Set-Cookie',value);
  return new Response(null,{status:303,headers});
}

export function validBearer(token) {
  return typeof token?.access_token==='string' && token.access_token.length<=8192 &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(token.access_token) &&
    typeof token.token_type==='string' && token.token_type.toLowerCase()==='bearer' &&
    Number.isSafeInteger(token.expires_in) && token.expires_in>0;
}

export async function redeem(cfg, code, verifier) {
  const signal=AbortSignal.timeout(10000),started=Date.now();
  const call=async(path,options)=>{
    let value;
    try {
      const res=await fetch(`${cfg.issuer}/oauth2/v1/${path}`,{...options,redirect:'manual',signal});
      value=await confirmedJson(res,signal,32*1024);
    } catch {throw Error(`${path}_unavailable`);}
    if(!value) throw Error(`${path}_rejected`);
    return value;
  };
  const tokens=await call('token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',
    client_id:cfg.client,redirect_uri:cfg.redirect,code,code_verifier:verifier})});
  if (!validBearer(tokens)) throw Error('invalid token response');
  const expires=started+Math.min(3600,tokens.expires_in)*1000;
  if(expires<=Date.now()) throw Error('expired token');
  // No unverified ID-token claims, caller-supplied access tokens, or stored refresh tokens.
  const info=await call('userinfo',{headers:{Authorization:`Bearer ${tokens.access_token}`}});
  if (typeof info.sub!=='string' || !info.sub.trim() || info.sub.length>255 ||
      (info.authId!==undefined && info.authId!==info.sub)) throw Error('invalid subject');
  const label=[info.nickname,info.preferred_username,info.name].find(v=>typeof v==='string'&&v.trim());
  const owner=await digest(JSON.stringify([cfg.issuer,info.sub]));
  const refreshToken=typeof tokens.refresh_token==='string' && tokens.refresh_token.length<=8192 &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(tokens.refresh_token) ? tokens.refresh_token : null;
  if(expires<=Date.now()) throw Error('expired token');
  return {owner,sub:info.sub,label:label?.slice(0,100)||'个人工作区',expires,accessToken:tokens.access_token,refreshToken};
}
