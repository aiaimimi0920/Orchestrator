import {authHeaders,bindingStatusEnabled,configuration,error,json,receiptEnabled} from './identity.mjs';
import {authRoute,session} from './session.mjs';
import {workspaceRequest} from './workspace.mjs';
import {enroll,queryBindingStatus,reconcileWorkspaceBindings} from './enrollment.mjs';
import {connectLoomDirect} from './naccount-bridge.mjs';
import {readBoundedBytes} from './bounded-body.mjs';
import {CATALOG_LIMIT,RECEIPT_LIMIT} from './catalog-sync.mjs';
import {cloudAssets} from './cloud-join.mjs';
import {probePath,remoteProof} from './remote-probe.mjs';
import {packageResponse} from './loom-assets.mjs';
import {computeRoute} from './compute-access.mjs';
import {applicationRoute} from './application-access.mjs';
export {BrowserGrant} from './session.mjs';
export {AccountHub} from './workspace.mjs';
// Keep old instances intact across migration, but expose no public route to them.
export {HubCoordinatorDo} from '../build/worker/shim.mjs';
const releaseId=typeof __ORCH_RELEASE_ID__==='string'?__ORCH_RELEASE_ID__:undefined;

async function route(req,env) {
  const url=new URL(req.url), path=url.pathname;
  const cfg=configuration(env);
  if(req.headers.has('X-Orch-Remote-Proof')) return error('reserved header',403);
  // An outbound project proxy may decorate all requests to the configured
  // hostname. Never pass that secret on to assets or other applications.
  if(req.headers.has('X-Orch-Remote') && !/^\/w\/[a-f0-9]{64}\/v1\/remote-probe$/.test(path)) {
    const headers=new Headers(req.headers);
    headers.delete('X-Orch-Remote');
    req=new Request(req,{headers});
  }
  if(path==='/v1/health' && req.method==='GET') return json({status:'ok',edition:'cloudflare_edge',
    auth:'naccount',login_configured:!!cfg,releaseId}); // no tenant occupancy or identity
  if(path==='/mcp') return error('请使用工作区的 MCP 地址和受限令牌。',401);
  if((path==='/' || path==='/index.html') && ['GET','HEAD'].includes(req.method)) {
    const res=await env.ASSETS.fetch(req);
    const out=new Response(res.body,res);
    for(const [k,v] of Object.entries(authHeaders)) out.headers.set(k,v);
    // no-referrer on the form's document makes Chromium send Origin:null
    // on same-origin navigation POST. Keep strict Origin checks at the BFF.
    out.headers.set('Referrer-Policy','same-origin');
    out.headers.set('Content-Security-Policy',"frame-ancestors 'none'");
    return out;
  }
  if(!cfg || url.origin!==cfg.origin) {
    if(path==='/auth/session' && req.method==='GET') return json({mode:'naccount',configured:false,session:null});
    return cfg?error('请使用已登记的工作区域名。',421):error('NAccount 登录未配置。',503);
  }
  if(path.startsWith('/orch-packages/')) return packageResponse(req,env.ASSETS);
  if(path.startsWith('/auth/application/')) return applicationRoute(req,env,cfg,
    (request,workspace,target)=>workspaceRequest(request,env,workspace,target,true));
  if(path.startsWith('/auth/compute/') || path.startsWith('/auth/evaluation/')) {
    if(!cloudAssets && path.startsWith('/auth/compute/')) return error('not found',404);
    return computeRoute(req,env,cfg,async (request,workspace,target)=>{
      if(target==='/v1/builds' && bindingStatusEnabled(cfg,env) && !(await reconcileWorkspaceBindings(env,cfg,workspace)).ok)
        return error('无法复核 Loom 绑定状态。',503);
      return workspaceRequest(request,env,workspace,target,true);
    });
  }
  if(path.startsWith('/auth/')) return authRoute(req,env,cfg);
  if(cloudAssets && !url.search && req.method==='GET' &&
      (path===`/orch-launch-${cloudAssets.bootstrap}` || path===`/orch-node-${cloudAssets.node}` ||
        (typeof __ORCH_REMOTE_PROBE__==='string' && path===`/orch-probe-${__ORCH_REMOTE_PROBE__}`))) {
    const asset=await env.ASSETS.fetch(new Request(url));
    if(asset.status!==200) return error('not found',404);
    return new Response(asset.body,{headers:{'Content-Type':'application/octet-stream',
      'X-Content-Type-Options':'nosniff','Cache-Control':'public, max-age=31536000, immutable'}});
  }
  if(req.headers.has('X-Orch-Hub-Id') || req.headers.has('X-Orch-Owner') || req.headers.has('X-Orch-Naccount-Vault') ||
      req.headers.has('X-Orch-Live-Binding')) return error('不接受客户端指定资源归属。',403);
  if(path==='/v1/loom/enroll') {
    if(req.method!=='POST' || url.search) return error('未知的 Loom 登记请求。',404);
    return enroll(req,env,cfg);
  }
  if(path==='/v1/loom/connect') {
    if(req.method!=='POST' || url.search) return error('未知的 Loom 直连请求。',404);
    return connectLoomDirect(req,env,cfg);
  }
  if(path.startsWith('/v1/')) {
    const s=await session(req,env,cfg);
    if(!s) return error('请先登录 NAccount。',401);
    if(req.headers.get('X-Orch-Session')!==s.guard ||
      (!['GET','HEAD'].includes(req.method) && req.headers.get('Origin')!==cfg.origin))
      return error('当前账号或请求来源已变更，请重新进入工作区。',403);
    if(path==='/v1/nodes/ws' || path==='/v1/pairing/complete') return error('请使用设备接入地址。',404);
    if(bindingStatusEnabled(cfg,env)) {
      // The build dashboard and handoff actions also resolve account-scoped Loom hosts.
      if((path==='/v1/looms' && req.method==='GET') || path==='/v1/builds') {
        const rec=await reconcileWorkspaceBindings(env,cfg,s.workspace);
        if(!rec.ok) return error('无法复核 Loom 绑定状态，请稍后重试。',503);
      } else {
        const targetLoom=/^\/v1\/looms\/(loom-[a-f0-9]{64})\/(?:resources|access\/[1-9]\d{0,15})$/.exec(path);
        if(targetLoom) {
          const check=await queryBindingStatus(env,cfg,s.workspace,targetLoom[1]);
          if(check.observation==='revoked')
            return path.endsWith('/resources')?error('not found',404):error('该 Loom 绑定已在 NAccount 撤销。',403);
          if(check.observation==='not_found')
            return error(path.endsWith('/resources')?'not found':'未登记。',404);
          if(check.observation==='denied') {
            if(req.method!=='DELETE') return error('该 Loom 绑定当前未获 NAccount 授权。',403);
          } else if(check.observation!=='active') {
            return error('无法复核 Loom 绑定状态，请稍后重试。',503);
          }
        }
      }
    }
    return workspaceRequest(req,env,s.workspace,path,true,s.vault||null);
  }
  const machine=/^\/w\/([a-f0-9]{64})(\/.*)$/.exec(path);
  if(machine) {
    const [,id,rest]=machine;
    if(cloudAssets && rest===probePath && req.method==='POST' && !url.search) {
      const proof=await remoteProof(req,env,id);
      if(!proof) return error('probe unavailable',403);
      return workspaceRequest(req,env,id,rest,false,null,null,proof);
    }
    const syncMatch=/^\/v1\/looms\/(loom-[a-f0-9]{64})\/(publish|receipt|local-pair|otter-pair)$/.exec(rest);
    const managedPair=bindingStatusEnabled(cfg,env) && req.method==='POST' && ['local-pair','otter-pair'].includes(syncMatch?.[2]);
    const publish=req.method==='PUT' && syncMatch?.[2]==='publish';
    const receipt=receiptEnabled(cfg,env) && req.method==='POST' && syncMatch?.[2]==='receipt';
    if(!url.search && (publish || managedPair || receipt)) {
      // Finish bounded ingress before DO forwarding: a DO returning 413
      // mid-stream can otherwise truncate the outer Worker's error response.
      const {data,status}=await readBoundedBytes(req,AbortSignal.timeout(10000),publish?CATALOG_LIMIT:RECEIPT_LIMIT,true);
      if(status) return error('目录请求无效。',status);
      let verifiedBinding=null;
      if(bindingStatusEnabled(cfg,env)) {
        const check=await queryBindingStatus(env,cfg,id,syncMatch[1]);
        if(check.observation==='revoked') return error('该 Loom 绑定已在 NAccount 撤销。',403);
        if(check.observation==='not_found') return error(receipt?'未确认回执。':'未在当前工作区登记该 Loom。',404);
        if(check.observation==='denied') return error('该 Loom 绑定当前未获 NAccount 授权。',403);
        if(check.observation!=='active') return error('无法复核 Loom 绑定状态，请稍后重试。',503);
        verifiedBinding=`${check.bindingVersion}:${check.enrollmentGeneration}`;
      }
      const bounded=new Request(req.url,{method:req.method,headers:{'Content-Type':'application/json'},body:data});
      return workspaceRequest(bounded,env,id,rest,false,null,verifiedBinding);
    }
    const allowed=(rest==='/v1/nodes/ws' && req.method==='GET' && req.headers.get('Upgrade')?.toLowerCase()==='websocket') ||
      (rest==='/v1/pairing/complete' && req.method==='POST') ||
      (rest==='/v1/loom-outputs' && req.method==='POST' && !url.search) ||
      (cloudAssets && ['/v1/cloud-joins','/v1/cloud-control'].includes(rest) && req.method==='POST' && !url.search) ||
      (rest.startsWith('/v1/snapshots/') && ['GET','PUT'].includes(req.method)) ||
      (rest==='/mcp' && req.method==='POST' && req.headers.get('Authorization')?.startsWith('Bearer orch_mcp_'));
    if(!allowed) return error('此地址只接受已授权的设备、快照票据或 MCP 客户端。',401);
    if(rest==='/mcp' && bindingStatusEnabled(cfg,env)) {
      const rec=await reconcileWorkspaceBindings(env,cfg,id);
      if(!rec.ok) return error('无法复核 Loom 绑定状态，请稍后重试。',503);
    }
    return workspaceRequest(req,env,id,rest,false);
  }
  return error('not found',404);
}
export default {async fetch(req,env) {
  try{return await route(req,env);} catch{return error('控制面暂不可用，请稍后重试。',503);}
}};
