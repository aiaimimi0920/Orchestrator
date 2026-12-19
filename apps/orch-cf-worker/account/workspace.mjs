import {HubCoordinatorDo} from '../build/worker/shim.mjs';
import {base64url,catalogPreview,configuration,error,random,receiptPreview} from './identity.mjs';
import {receiveCatalog,receiveReceiptQuery} from './catalog-sync.mjs';
import {BINDING_SUSPEND_URL,BINDING_TOMBSTONE_URL,ENROLLED_LOOMS_URL,ENROLLMENT_URL} from './enrollment.mjs';
import {readBoundedBytes,readBoundedJson} from './bounded-body.mjs';
import {LoomRegistry} from './loom-registry.mjs';
import {verifyWorkspaceBinding} from './workspace-binding.mjs';

// A distinct SQLite DO class prevents address collisions with old, caller-
// selected HubCoordinatorDo names. The native engine still owns all mutations,
// WebSocket fencing, alarms, lease encryption and ticket verification.
export class AccountHub {
  constructor(ctx,env) {
    this.looms=new LoomRegistry(ctx.storage);
    this.workspace=ctx.id.toString();
    const cfg=configuration(env);
    this.preview=catalogPreview(cfg);
    this.receipts=receiptPreview(cfg,env);
    ctx.blockConcurrencyWhile(async()=>{
      const enc=new TextEncoder();
      const key=await crypto.subtle.importKey('raw',enc.encode(env.ORCH_MASTER_SECRET),
        {name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
      if(!await verifyWorkspaceBinding(ctx.storage,this.workspace,key,env.ORCH_RESTORE_POLICY)) return;
      const scoped=await crypto.subtle.sign('HMAC',key,enc.encode(`orch.account.v1:${ctx.id}`));
      this.internal=random(); // never transmitted outside this object
      this.hub=new HubCoordinatorDo(ctx,{ORCH_MASTER_SECRET:base64url(scoped),ORCH_WORKSPACE:ctx.id.toString(),
        ORCH_ADMIN_TOKEN:this.internal,SNAPSHOT_BUCKET:env.SNAPSHOT_BUCKET});
      // Restoring SQLite does not restore live sockets or necessarily the alarm.
      // Reconcile before publishing stale online state to the first reader.
      if(!ctx.getWebSockets().length) {
        const pending=ctx.storage.sql.exec(`SELECT 1 WHERE
          EXISTS(SELECT 1 FROM node_sessions) OR EXISTS(SELECT 1 FROM nodes WHERE online=1)
          OR EXISTS(SELECT 1 FROM tasks WHERE state IN ('dispatched','running'))
          OR EXISTS(SELECT 1 FROM orch_dag_repair)`).toArray().length;
        // An older workspace or a SQL-only restore can have expiring rows
        // without an alarm. Only inspect the verified workspace.
        if(pending || (await ctx.storage.getAlarm()===null && ctx.storage.sql.exec(`SELECT 1 WHERE
          EXISTS(SELECT 1 FROM pairing_codes) OR EXISTS(SELECT 1 FROM lease_audit)
          OR EXISTS(SELECT 1 FROM mcp_clients)`).toArray().length))
          await this.hub.alarm();
      }
    });
  }
  async fetch(req) {
    if(!this.hub) return error('工作区校验未通过，请联系管理员检查恢复点与密钥。',503);
    const parsedUrl=new URL(req.url), path=parsedUrl.pathname;
    const owner=req.headers.get('X-Orch-Owner')==='verified';
    const sync=/^\/v1\/looms\/(loom-[a-f0-9]{64})\/(publish|receipt|access\/([1-9]\d{0,15}))$/.exec(path);
    if(sync) {
      if(!this.preview || parsedUrl.search) return error('not found',404);
      if(!owner && sync[2]==='publish' && req.method==='PUT')
        return receiveCatalog(req,this.looms,this.workspace,sync[1]);
      if(!owner && this.receipts && sync[2]==='receipt' && req.method==='POST')
        return receiveReceiptQuery(req,this.looms,this.workspace,sync[1]);
      if(owner && sync[3] && ['PUT','DELETE'].includes(req.method)) {
        const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),64);
        if(status || !value || Array.isArray(value) || typeof value!=='object' || Object.keys(value).length)
          return error('授权请求只接受空对象。',status||400);
        return this.looms.setAccess(sync[1],Number(sync[3]),req.method==='PUT');
      }
      return error('not found',404);
    }
    if(path==='/internal/loom/enroll') {
      if(req.url!==ENROLLMENT_URL || req.method!=='POST' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),4096);
      if(status) return error('登记元数据无效。',status);
      return this.looms.enroll(value);
    }
    if(path==='/internal/loom/enrolled') {
      if(req.url!==ENROLLED_LOOMS_URL || req.method!=='GET' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      return this.looms.enrolledIds();
    }
    if(path==='/internal/loom/tombstone') {
      if(req.url!==BINDING_TOMBSTONE_URL || req.method!=='POST' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),1024);
      if(status) return error('撤销回执无效。',status);
      return this.looms.recordTombstone(value);
    }
    if(path==='/internal/loom/suspend') {
      if(req.url!==BINDING_SUSPEND_URL || req.method!=='POST' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),512);
      if(status || typeof value?.loomId!=='string') return error('暂停请求无效。',status||400);
      return this.looms.suspendDenied(value.loomId);
    }
    if(path==='/v1/looms') {
      if(req.method!=='GET' || !owner) return error('not found',404);
      return this.looms.list();
    }
    const loomResources=/^\/v1\/looms\/([^/]+)\/resources$/.exec(path);
    if(loomResources) {
      if(req.method!=='GET' || !owner) return error('not found',404);
      let loomId;
      try { loomId=decodeURIComponent(loomResources[1]); } catch { return error('not found',404); }
      return this.looms.getResources(loomId,this.preview);
    }
    if (owner) {
      req=new Request(req);
      req.headers.set('Authorization',`Bearer ${this.internal}`);
    }
    return this.hub.fetch(req);
  }
  alarm(){
    if(!this.hub) throw Error('workspace binding unavailable');
    return this.hub.alarm();
  }
  webSocketMessage(ws,message){
    if(!this.hub) return ws.close(1011,'workspace unavailable');
    return this.hub.webSocketMessage(ws,message);
  }
  webSocketClose(ws,code,reason,clean){ return this.hub?.webSocketClose(ws,code,reason,clean); }
  webSocketError(ws,error){ return this.hub?.webSocketError(ws,error); }
}

export async function workspaceRequest(req,env,id,path,owner) {
  // Avoid forwarding an already oversized upload to a DO. An inner 413
  // racing the ingress stream can reset the client connection instead.
  // Keep the storage-side length check and FixedLengthStream authoritative.
  if(req.method==='PUT' && path.startsWith('/v1/snapshots/') &&
      Number(req.headers.get('Content-Length'))>32*1024*1024)
    return error('快照不能超过 32 MiB。',413);
  const ns=env.ACCOUNT_HUB;
  let target;
  try { target=ns.idFromString(id); } catch { return new Response('unknown workspace',{status:404}); }
  const url=new URL(req.url);
  url.pathname=path;
  const headers=new Headers();
  // Do not forward cookies, user-provided internal selectors, or unneeded
  // authorization. Only delegated MCP calls carry a client bearer downstream.
  for (const k of ['Content-Type','Upgrade','Sec-WebSocket-Protocol']) {
    const value=req.headers.get(k); if(value) headers.set(k,value);
  }
  if(owner) headers.set('X-Orch-Owner','verified');
  else if(path==='/mcp') headers.set('Authorization',req.headers.get('Authorization')||'');
  // Bound control requests before DO forwarding. Keep raw JSON bytes: MCP
  // cursors can be valid u64 values outside JS Number's exact integer range.
  let body=req.body;
  if(req.method==='POST' && body && !path.startsWith('/v1/looms/')) {
    const signal=AbortSignal.timeout(10000);
    try {
      const result=await readBoundedBytes(req,signal,2*1024*1024);
      if(result.status) return error('控制请求过大或无效。',result.status);
      body=result.data;
    } catch {
      return error('无法读取控制请求。',signal.aborted?408:400);
    }
  }
  const res=await ns.get(target).fetch(new Request(url,{method:req.method,headers,body,redirect:'manual'}));
  if(res.status===101) return res;
  const out=new Response(res.body,res);
  out.headers.set('Cache-Control','private, no-store');
  out.headers.set('Referrer-Policy','no-referrer');
  out.headers.set('X-Content-Type-Options','nosniff');
  return out;
}
