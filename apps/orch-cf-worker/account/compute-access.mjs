import {cookie,digest,error,json,random,readCookie,validHandle} from './identity.mjs';
import {grant,realm,session} from './session.mjs';
import {readBoundedJson} from './bounded-body.mjs';
import {device,outputPath} from './cloud-control.mjs';
import {cloudIdentity} from './cloud-providers.mjs';
import {evaluationTargets,evaluationApi} from './evaluation-access.mjs';
import {trialOffer} from './cloud-trial.mjs';

const denied=()=>error('未授权此计算操作。',403);
const expired=()=>error('计算授权已失效。',401);
const codePattern=/^(\d{13})\.([A-Za-z0-9_-]{43})$/;
const renewalPattern=/^renew\.(86400|604800|2592000)\.(\d{13})\.([A-Za-z0-9_-]{43})$/;
const refreshPattern=/^Bearer orch_refresh_(\d{13}\.[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const refreshTtls=new Set([86400,604800,2592000]);
const taskPattern=/^task_[sw][a-f0-9]{32}$/;
const fields=(v,names)=>v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>names.includes(k));
const projectActions=['project_missing','project_put','stage','project_status'];

// The browser enters a public challenge. Only its originating CLI holds the
// verifier. Polling unknown challenges never allocates persistent state.
export async function computeRoute(req,env,cfg,forward) {
  const url=new URL(req.url),evaluation=url.pathname.startsWith('/auth/evaluation/'),scope=evaluation?'evaluation':'compute';
  const path=url.pathname.slice(6+scope.length),post=req.method==='POST';
  const h=req.headers,auth=h.get('Authorization');
  if(url.origin!==cfg.origin || (!post && req.method!=='GET') || h.has('Upgrade') ||
    [...h.keys()].some(k=>k.toLowerCase().startsWith('x-orch-') && k.toLowerCase()!=='x-orch-session')) return denied();
  if(path==='/authorize' && post && !url.search) {
    if(auth || h.get('Origin')!==cfg.origin) return denied();
    const s=await session(req,env,cfg);
    if(!s || s.guard!==h.get('X-Orch-Session')) return denied();
    if(!s.expires) return error('请重新登录后授权。',409);
    const {value}=await readBoundedJson(req,AbortSignal.timeout(10000),evaluation?8192:512);
    const targets=evaluation?evaluationTargets(value?.code):null;
    const life=!evaluation && typeof value?.code==='string' && value.code.startsWith('life.');
    const lifecycle=life?value.code.slice(63):null;
    if(life && (value.code[62]!=='.' || !cloudIdentity(lifecycle) || value.direct===true)) return denied();
    const raw=targets||life?value.code.slice(5,62):value?.code;
    const renewal=!targets && !life && typeof raw==='string' && renewalPattern.exec(raw);
    const code=renewal?`${renewal[2]}.${renewal[3]}`:raw;
    const rememberSecs=renewal?Number(renewal[1]):0;
    const now=Date.now(),until=Number(typeof code==='string'?codePattern.exec(code)?.[1]:NaN);
    if(!(until>now && until<=now+330000) || value.scope!==scope || (evaluation && !targets)) return error('授权码格式错误或已过期。',400);
    if(!evaluation && ((value.remember_secs===undefined?0:value.remember_secs)!==rememberSecs || (rememberSecs && value.direct===true))) return denied();
    const sid=readCookie(req,cfg,'session'),parent=env.BROWSER_GRANT.idFromName('session:'+sid).toString();
    const expires=rememberSecs?now+rememberSecs*1000:Math.min(now+3600000,s.expires);
    const retain=rememberSecs && await grant(env,'session',sid,'retain-compute',{guard:s.guard,realm:s.realm,expires});
    if(rememberSecs && !(retain>=expires)) return expired();
    const grantId=evaluation?code+'.'+await digest(value.code.slice(63)):code;
    const ok=await grant(env,scope,grantId,'compute/offer',{workspace:s.workspace,parent,realm:realm(cfg),until,expires,rememberSecs,
      ...(evaluation?{targets}:{direct:value.direct===true,lifecycle})});
    if(!ok) return error('授权码已使用。',409);
    const result=json({authorized:true,expires});
    // Keep the logout handle only. Session reads still enforce the original identity deadline.
    if(retain) result.headers.append('Set-Cookie',cookie(cfg,'session',sid,Math.ceil((retain-now)/1000)));
    return result;
  }
  if(h.has('Cookie') || h.has('X-Orch-Session') || h.has('Origin')) return denied();
  // Redeem a fresh one-day challenge directly into a non-exportable cloud
  // grant. There is no CLI exchange, bearer or renewable key for this plan.
  if(!evaluation && path==='/cloud-trials' && post && !url.search && !auth) {
    const {value}=await readBoundedJson(req,AbortSignal.timeout(10000),2048);
    if(!trialOffer(value)) return denied();
    const {until,proof,...plan}=value;
    const code=until+'.'+await digest(`orch-cli:86400:${cfg.origin}:${until}:${proof}`);
    const r=await grant(env,scope,code,'trial/open',{realm:realm(cfg),plan});
    return r?json({code,...r}):error('独立授权不存在或已使用。',409);
  }
  const exchange=path==='/exchange' && post && !url.search;
  const refresh=path==='/refresh' && post && !url.search;
  const logout=path==='/logout' && post && !url.search;
  const refreshCredential=refresh || (logout && auth?.startsWith('Bearer orch_refresh_'));
  let code,token,lifecycle,exchangeData;
  if(exchange) {
    const {value}=await readBoundedJson(req,AbortSignal.timeout(10000),evaluation?8192:512);exchangeData=value;
    if(auth || !validHandle(value?.proof) || !Number.isSafeInteger(value.until) ||
        value.until<=Date.now() || value.until>Date.now()+330000) return denied();
    if(value.remember_secs!==undefined && value.remember_secs!==0 &&
        (evaluation || value.lifecycle!==undefined || !refreshTtls.has(value.remember_secs))) return denied();
    if(evaluation && (typeof value.targets!=='string' || value.targets.length>3500)) return denied();
    if(value.lifecycle!==undefined && (evaluation || typeof value.lifecycle!=='string' || !cloudIdentity(value.lifecycle))) return denied();
    lifecycle=value.lifecycle;
    const prefix=evaluation?`orch-evaluation:${value.targets}`:value.lifecycle?`orch-life:${value.lifecycle}`:
      value.remember_secs?`orch-cli:${value.remember_secs}`:'orch-cli';
    code=value.until+'.'+await digest(`${prefix}:${cfg.origin}:${value.until}:${value.proof}`);
    if(evaluation) code+='.'+await digest(value.targets);
    token=random();
  } else if(refreshCredential) {
    const match=refreshPattern.exec(auth||'');
    if(!match || evaluation) return expired();
    [,code,token]=match;
  } else {
    const pattern=evaluation?/^Bearer orch_evaluation_(\d{13}\.[\w-]{43}\.[\w-]{43})\.([\w-]{43})$/:/^Bearer orch_compute_(\d{13}\.[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
    const match=pattern.exec(auth||'');
    if(!match) return expired();
    [,code,token]=match;
  }
  const claim={realm:realm(cfg),key:await digest(token)};
  const call=(action,data)=>grant(env,scope,code,'compute/'+action,{...claim,...data});
  const refreshKey=refresh?await digest(token):null;
  const refreshState=refresh?await grant(env,scope,code,'compute/refresh-check',{realm:realm(cfg),refreshKey}):null;
  if(refresh) {
    if(!refreshState) return expired();
    const parent=env.BROWSER_GRANT.get(env.BROWSER_GRANT.idFromString(refreshState.parent));
    const check=await parent.fetch('https://grant.internal/compute-parent');
    if(!check.ok || await check.json()!==refreshState.workspace) return expired();
  }
  const refreshToken=exchange && exchangeData.remember_secs?random():null;
  const nextToken=refresh?random():null;
  const s=exchange?await call('exchange',{lifecycle,rememberSecs:exchangeData.remember_secs,
    refreshKey:refreshToken?await digest(refreshToken):null}):refresh?await grant(env,scope,code,'compute/refresh',
    {realm:realm(cfg),refreshKey,newKey:await digest(nextToken)}):refreshCredential?await grant(env,scope,code,'compute/refresh-check',
    {realm:realm(cfg),refreshKey:await digest(token)}):await call('read',lifecycle?{lifecycle}:{});
  if(exchange && s===null) return json({pending:true},202);
  if(!s) return expired();
  if(logout) return await call('revoke')?json({revoked:true}):expired();
  if(refresh) {
    if(s.refreshExpires<=Date.now()) return expired();
    return json({workspace:s.workspace,scope,expires:s.expires,refresh_expires:s.refreshExpires,
      refresh_token:`orch_refresh_${code}.${token}`,token:`orch_compute_${code}.${nextToken}`,refresh_count:s.refreshCount,last_refresh_ms:s.lastRefreshAt});
  }
  const ns=env.BROWSER_GRANT,parent=ns.get(ns.idFromString(s.parent));
  const check=await parent.fetch(s.rememberSecs?'https://grant.internal/compute-parent':'https://grant.internal/parent');
  if(!check.ok || await check.json()!==s.workspace || s.expires<=Date.now()) return expired();
  if(exchange || (path==='/session' && !post && !url.search)) return json({workspace:s.workspace,expires:s.expires,
    scope,direct:s.direct===true,...(evaluation?{targets:s.targets}:s.lifecycle?{lifecycle:s.lifecycle}:{}),...(exchange?{
      token:`orch_${scope}_${code}.${token}`,...(refreshToken?{refresh_token:`orch_refresh_${code}.${refreshToken}`,refresh_expires:s.refreshExpires}:{})}: {})});
  if(evaluation) return evaluationApi(req,path,url.search,s,(request,target)=>forward(request,s.workspace,target),ids=>call('track',{ids,manual:false}));
  if(path==='/v1/cloud-trials' && post && !url.search && !s.direct && !s.lifecycle) {
    const {value:v}=await readBoundedJson(req,AbortSignal.timeout(10000),256);
    if(!fields(v,['code','action']) || typeof v.code!=='string' || !codePattern.test(v.code) || !['status','stop'].includes(v.action)) return denied();
    const r=await grant(env,scope,v.code,'trial/'+v.action,{workspace:s.workspace,realm:realm(cfg)});
    return r?json(r):denied();
  }
  return computeApi(req,path,url.search,s,(request,target)=>forward(request,s.workspace,target),(ids,manual)=>call('track',{ids,manual}));
}

function buildTask(t,manual=false) {
  if(!fields(t,['title','project_id','timeout_secs','affinity','pinned_node_id','requires_approval','max_retries',
    'retry_on_disconnect','required_os','required_tags','payload']) || t.affinity!=='pin_local_only' ||
    t.requires_approval!==true || t.max_retries!==0 || t.retry_on_disconnect!==false || t.timeout_secs!==600 ||
    typeof t.pinned_node_id!=='string' || !t.pinned_node_id) return false;
  const p=t.payload;
  if(!fields(p,['kind','command','args','env']) || p.kind!=='build_test' || !fields(p.env,[])) return false;
  if(manual) return typeof t.project_id==='string' && /^[\w.-]{1,128}$/.test(t.project_id) &&
    t.title==='Cargo · '+t.project_id && p.command==='cargo' && Array.isArray(p.args) &&
    ['["build","--frozen"]','["build","--frozen","--release"]'].includes(JSON.stringify(p.args));
  if(t.project_id!=='build' || !device.test(t.pinned_node_id) || !outputPath(p)) return false;
  if(p.command==='cargo') return true;
  const a=p.args.slice(0,-2),rust=p.command==='rustc';
  if(a.at(-1)===(rust?'-O':'-O2')) a.pop();
  const root=/^orch-src-([a-f0-9]{64})\//.exec(a[0]||'');
  if(!root || !/^build-[a-f0-9]{32}$/.test(p.args.at(-1))) return false;
  if(rust && (a.length!==2 || a.pop()!=='-Cincremental=orch-inc-'+root[1])) return false;
  return a.every(v=>v.startsWith(root[0]) && /^(?:[\w-]+\/){0,8}[\w-][\w.-]*\.(?:rs|cpp|c)$/.test(v.slice(root[0].length)));
}

// Cloud callers supply source and a reviewed device snapshot, never a command,
// vendor credential or callback. A lost response is reconciled via lookup(key).
export async function cloudBuild(v,s,send,track) {
  if(s.direct || s.lifecycle || !fields(v,['key','route','approved','node_id','identity','baseline','cents','deadline','digest','files']) ||
      typeof v.key!=='string' || !/^[a-f0-9]{32}$/.test(v.key) || !['resident','scheduled'].includes(v.route) ||
      v.approved!==true || !Number.isSafeInteger(v.deadline) || v.deadline>s.expires) return denied();
  if(s.tasks.length+(s.manualCount||0)>=64) return error('本次计算授权任务已满。',429);
  const {key,...binding}=v,control='/v1/cloud-control';
  const ready=await send(control,{action:'build_preflight',...binding});
  if(!ready.ok) return ready;
  const {reservation}=await ready.json();
  if(typeof reservation!=='string' || !/^[0-9a-f-]{36}$/.test(reservation)) return denied();
  const task={title:'rustc · build-'+key,project_id:'build',timeout_secs:600,affinity:'pin_local_only',pinned_node_id:v.node_id,
    requires_approval:true,max_retries:0,retry_on_disconnect:false,required_os:'linux',required_tags:['rustc','arch:x86_64','cpu','orch:capacity:100:0:1:1'],
    payload:{kind:'build_test',command:'rustc',args:[`orch-src-${v.digest}/main.rs`,`-Cincremental=orch-inc-${v.digest}`,'-O','-o','build-'+key],env:{}}};
  if(!buildTask(task)) return denied();
  const submitted=await send('/v1/task-submissions',{action:'submit',key,task});
  if(!submitted.ok) return submitted;
  const receipt=await submitted.json(),id=receipt.task?.task_id;
  if(receipt.key!==key || receipt.created!==true || !taskPattern.test(id) || receipt.task.state!=='awaiting_approval' ||
      !await track([id],false)) return error('请按原 key 核对任务，未调度。',409);
  const result=await send(control,{action:'schedule',...binding,reservation,task:id});
  if(!result.ok) return json({task:id,key,error:'调度未确认，请核对原任务，勿重投。'},409);
  return result;
}

async function computeApi(req,path,search,s,forward,track) {
  const post=req.method==='POST';
  const send=(target,body,query='')=>forward(new Request(new URL(target+query,req.url),body?{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}),target);
  const task=/^\/v1\/tasks\/(task_[sw][a-f0-9]{32})(\/events|\/approve)?$/.exec(path);
  if(search && (post || task?.[2]!=='/events' || search!=='?after_seq=0&limit=64&tail=1')) return denied();
  let v;
  if(post) {
    const r=await readBoundedJson(req,AbortSignal.timeout(10000),384*1024);
    if(r.status || !r.value || typeof r.value!=='object' || Array.isArray(r.value)) return error('计算请求无效。',r.status||400);
    v=r.value;
  }
  const status=()=>send('/v1/cloud-control',{action:'status'});
  const retained=async id=>{
    const r=await status();return r.ok && (await r.json()).some(n=>n.outputs.some(o=>o.task===id));
  };
  if(task) {
    if(post) return task[2]==='/approve' && v.approved===true && s.tasks.includes(task[1])?send(path,{approved:true}):denied();
    if(task[2]==='/approve' || (!s.tasks.includes(task[1]) && !await retained(task[1]))) return denied();
    return send(path,null,search);
  }
  if(!post && ['/v1/nodes','/v1/builds'].includes(path)) {
    const r=await send(path);if(!r.ok) return r;
    const data=await r.json();
    if(path==='/v1/builds') return json({cloud_nodes:data.cloud_nodes.map(({node_id,status,joined})=>({node_id,status,joined}))});
    return json(data.filter(n=>s.direct || device.test(n.node_id)).map(({node_id,online,os,tags,workspaces,metrics,last_heartbeat_ms})=>
      ({node_id,online,os,tags,metrics,last_heartbeat_ms,workspaces:workspaces.map(({project_id})=>({project_id}))})));
  }
  if(!post) return denied();
  if(path==='/v1/cloud-builds') return cloudBuild(v,s,send,track);
  if(path==='/v1/cloud-control') {
    if(v.action==='status') {
      const r=await status();if(!r.ok) return r;
      return json((await r.json()).map(({link,standbySession,...row})=>
        s.lifecycle===row.id?{...row,standbySession}:row));
    }
    // This grant can never invoke the provider resume adapter (action: wake).
    if(['schedule','demand_status'].includes(v.action) && taskPattern.test(v.task) && s.tasks.includes(v.task) &&
        (!s.lifecycle || s.lifecycle===v.node_id) && (v.action!=='schedule' || (v.approved===true && v.deadline<=s.expires &&
        v.route===undefined && v.reservation===undefined))) return send(path,v);
    if(['warm','sleep'].includes(v.action) && s.lifecycle && s.lifecycle===v.node_id &&
        fields(v,['action','node_id','session']) && typeof v.session==='string' && /^[a-f0-9]{32}$/.test(v.session))
      return send(path,{action:v.action,node_id:v.node_id,session:v.session});
    if(projectActions.includes(v.action) || (v.action==='read' && taskPattern.test(v.task)) ||
        (v.action==='collect' && s.tasks.includes(v.task))) return send(path,v);
    return denied();
  }
  const kind=path==='/v1/task-submissions'?'task':path==='/v1/workflow-submissions'?'workflow':null;
  if(!kind || typeof v.key!=='string' || !/^[a-f0-9]{32}$/.test(v.key)) return denied();
  const single=kind==='task',manual=single && s.direct===true && v.action==='submit' && buildTask(v.task,true);
  if(v.action==='submit') {
    const w=v.workflow;
    if(single?!manual && !buildTask(v.task):!fields(w,['workflow_name','steps']) || !Array.isArray(w.steps) || w.steps.length<2 || w.steps.length>4 ||
      !w.steps.every(step=>fields(step,['step_key','after_steps','task']) && buildTask(step.task))) return denied();
    if(s.tasks.length+(s.manualCount||0)+(single?1:w.steps.length)>64) return error('本次计算授权任务已满。',429);
    if(manual) {
      const r=await send('/v1/nodes');if(!r.ok) return r;
      if(!(await r.json()).some(n=>n.node_id===v.task.pinned_node_id && n.online && Math.abs(Date.now()-n.last_heartbeat_ms)<=90000 &&
        n.workspaces.some(w=>w.project_id===v.task.project_id))) return denied();
    }
  } else if(v.action!=='lookup') return denied();
  const r=await send(path,{action:v.action,key:v.key,...(v.action==='submit'?{[kind]:v[kind]}:{})});
  if(!r.ok) return r;
  const receipt=await r.json(),ids=(single?[receipt.task]:receipt.workflow.tasks).map(t=>t.task_id);
  if(!ids.length || !ids.every(id=>taskPattern.test(id))) return denied();
  // A lookup or duplicate submission must never grant approval over another client's tasks.
  if(v.action==='submit' && receipt.created===true) {
    if(!await track(ids,manual)) return error('已提交，请在网页核对任务。',409);
  } else if(!ids.every(id=>s.tasks.includes(id))) return denied();
  return json(receipt,r.status);
}
