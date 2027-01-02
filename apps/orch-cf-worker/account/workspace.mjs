import {HubCoordinatorDo} from '../build/worker/shim.mjs';
import {base64url,catalogPreview,configuration,error,random,receiptEnabled} from './identity.mjs';
import {receiveCatalog,receiveReceiptQuery,receiveLocalPair,receiveOtterPair} from './catalog-sync.mjs';
import {BINDING_SUSPEND_URL,BINDING_TOMBSTONE_URL,ENROLLED_LOOMS_URL,ENROLLMENT_URL} from './enrollment.mjs';
import {drainQueuedCloudAppTasks,handleConnectedApps,handleInternalLoomConnect,LOOM_CONNECT_INTERNAL_URL,NACCOUNT_STORE_TOKENS_URL,storeNaccountTokens} from './naccount-bridge.mjs';
import {readBoundedBytes,readBoundedJson} from './bounded-body.mjs';
import {LoomRegistry} from './loom-registry.mjs';
import {verifyWorkspaceBinding} from './workspace-binding.mjs';
import {cloudAssets,CloudJoins} from './cloud-join.mjs';
import {CloudControl} from './cloud-control.mjs';
import {probeBinding,probePath,RemoteProbe} from './remote-probe.mjs';
import {LoomOutputs} from './loom-outputs.mjs';

// A distinct SQLite DO class prevents address collisions with old, caller-
// selected HubCoordinatorDo names. The native engine still owns all mutations,
// WebSocket fencing, alarms, lease encryption and ticket verification.
export class AccountHub {
  constructor(ctx,env) {
    this.looms=new LoomRegistry(ctx.storage);
    this.storage=ctx.storage;
    this.taskWaiters=new Map();
    this.env=env;
    this.workspace=ctx.id.toString();
    const cfg=configuration(env);
    this.cfg=cfg;
    this.preview=catalogPreview(cfg);
    this.receipts=receiptEnabled(cfg,env);
    ctx.blockConcurrencyWhile(async()=>{
      const enc=new TextEncoder();
      const key=await crypto.subtle.importKey('raw',enc.encode(env.ORCH_MASTER_SECRET),
        {name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
      if(!await verifyWorkspaceBinding(ctx.storage,this.workspace,key,env.ORCH_RESTORE_POLICY)) return;
      if(cloudAssets) {
        this.cloudJoins=new CloudJoins(ctx.storage,key,this.workspace);
        this.cloudJoins.expire();
        if(probeBinding(env,this.workspace) || ctx.storage.sql.exec(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_remote_probe'").toArray().length)
          this.remoteProbe=new RemoteProbe(ctx.storage);
      }
      const scoped=await crypto.subtle.sign('HMAC',key,enc.encode(`orch.account.v1:${ctx.id}`));
      this.internal=random(); // never transmitted outside this object
      this.hub=new HubCoordinatorDo(ctx,{ORCH_MASTER_SECRET:base64url(scoped),ORCH_WORKSPACE:ctx.id.toString(),
        ORCH_ADMIN_TOKEN:this.internal,SNAPSHOT_BUCKET:env.SNAPSHOT_BUCKET});
      if(cloudAssets) this.cloudControl=new CloudControl(ctx.storage,env,this.workspace,(task,approve)=>
        this.hub.fetch(new Request(`https://hub.internal/v1/tasks/${task}/${approve?'approve':'cancel'}`,{method:'POST',
          headers:{Authorization:`Bearer ${this.internal}`,'Content-Type':'application/json'},body:approve?'{"approved":true}':'{}'})));
      this.loomOutputs=new LoomOutputs(ctx.storage);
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
      await this.cloudControl?.scheduleExpiry();
      await this.loomOutputs.scheduleExpiry();
      await this.remoteProbe?.maintain();
    });
  }
  async fetch(req) {
    if(!this.hub) return error('工作区校验未通过，请联系管理员检查恢复点与密钥。',503);
    const parsedUrl=new URL(req.url), path=parsedUrl.pathname;
    const owner=req.headers.get('X-Orch-Owner')==='verified';
    if(path===probePath) {
      const binding=probeBinding(this.env,this.workspace);
      if(!cloudAssets || (!binding && this.env.ORCH_AG_PROBE_BINDING!==undefined)) return error('not found',404);
      if(owner && !this.remoteProbe) this.remoteProbe=new RemoteProbe(this.storage);
      return this.remoteProbe?.handle(req,owner,binding)??error('not found',404);
    }
    if(path==='/v1/loom-outputs') return this.loomOutputs.handle(req,owner);
    if(path==='/v1/cloud-control') return this.cloudControl?.handle(req,owner)??error('not found',404);
    if(path==='/v1/cloud-joins') return this.cloudJoins?.handle(req,owner,this.hub,this.internal)??error('not found',404);
    const sessionVault=owner?req.headers.get('X-Orch-Naccount-Vault'):null;
    const sync=/^\/v1\/looms\/(loom-[a-f0-9]{64})\/(publish|receipt|local-pair|otter-pair|access\/([1-9]\d{0,15}))$/.exec(path);
    if(sync) {
      if(parsedUrl.search || (sync[3] && !this.preview)) return error('not found',404);
      if(!owner && sync[2]==='publish' && req.method==='PUT')
        return receiveCatalog(req,this.looms,this.workspace,sync[1],req.headers.get('X-Orch-Live-Binding'));
      if(!owner && sync[2]==='local-pair' && req.method==='POST')
        return receiveLocalPair(req,this,sync[1]);
      if(!owner && sync[2]==='otter-pair' && req.method==='POST')
        return receiveOtterPair(req,this,sync[1]);
      if(!owner && this.receipts && sync[2]==='receipt' && req.method==='POST')
        return receiveReceiptQuery(req,this.looms,this.workspace,sync[1],!this.preview);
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
    if(path==='/internal/naccount/store-tokens') {
      if(req.url!==NACCOUNT_STORE_TOKENS_URL || req.method!=='POST' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),16*1024);
      if(status) return error('委托凭据无效。',status);
      return storeNaccountTokens(this.storage,this.env.ORCH_MASTER_SECRET,this.workspace,value);
    }
    if(path==='/internal/loom/connect') {
      if(req.url!==LOOM_CONNECT_INTERNAL_URL || req.method!=='POST' || req.headers.has('X-Orch-Owner'))
        return error('not found',404);
      const {value,status}=await readBoundedJson(req,AbortSignal.timeout(10000),16*1024);
      if(status || !value) return error('Loom 直连元数据无效。',status||400);
      return handleInternalLoomConnect(this.storage,this.looms,this.hub,this.internal,this.workspace,value);
    }
    if(path==='/v1/connected-apps') {
      if(req.method!=='GET' || !owner) return error('not found',404);
      return handleConnectedApps(this.storage,this.env,this.cfg,this.workspace,sessionVault);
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
      const watch=req.method==='GET' && parsedUrl.search==='?wait=1' && /^\/v1\/tasks\/(task_[sw][a-f0-9]{32})$/.exec(path);
      if(watch){
        const id=watch[1];
        // Only a wake-up hint. The native coordinator authenticates the socket,
        // persists the event and remains the sole source of the returned state.
        if(this.taskWaiters.size<64 && !this.taskWaiters.has(id) && this.storage.sql.exec(
          `SELECT 1 FROM tasks WHERE task_id=? AND state IN ('running','dispatched')`,id).toArray().length)
          await new Promise(resolve=>{
            const finish=()=>{clearTimeout(timer);this.taskWaiters.delete(id);resolve();};
            const timer=setTimeout(finish,3000);this.taskWaiters.set(id,finish);
          });
        parsedUrl.search='';req=new Request(parsedUrl,req);
      }
      req=new Request(req);
      req.headers.set('Authorization',`Bearer ${this.internal}`);
      req.headers.delete('X-Orch-Naccount-Vault');
    }
    const res=await this.hub.fetch(req);
    if(req.method==='POST' && (path.startsWith('/v1/task') || path.startsWith('/v1/workflow') || path==='/mcp')) {
      const drained=await drainQueuedCloudAppTasks(this.hub,this.storage,this.internal,this.env,this.cfg,this.workspace,sessionVault);
      if(drained>0 && (path==='/v1/tasks' || path==='/v1/task-submissions') && [200,201].includes(res.status)) {
        try {
          const original=await res.clone().json();
          const taskId=path==='/v1/tasks'?original?.task_id:original?.task?.task_id;
          if(typeof taskId==='string') {
            const fresh=await this.hub.fetch(new Request(`https://hub.internal/v1/tasks/${encodeURIComponent(taskId)}`,{
              headers:{Authorization:`Bearer ${this.internal}`},
            }));
            if(fresh.ok) {
              const updated=await fresh.json();
              return Response.json(path==='/v1/tasks'?updated:{...original,task:updated},{status:res.status,headers:res.headers});
            }
          }
        } catch { /* return original response */ }
      }
    }
    return res;
  }
  async alarm(){
    if(!this.hub) throw Error('workspace binding unavailable');
    this.cloudJoins?.expire();
    this.cloudControl?.expire();
    this.loomOutputs.expire();
    await this.hub.alarm();
    try {await this.cloudControl?.demand.tick();}
    finally {
      await this.cloudControl?.scheduleExpiry();
      await this.loomOutputs.scheduleExpiry();
      await this.remoteProbe?.maintain();
    }
  }
  async webSocketMessage(ws,message){
    if(!this.hub) return ws.close(1011,'workspace unavailable');
    const result=await this.hub.webSocketMessage(ws,message);
    if(this.taskWaiters.size && typeof message==='string' && message.length<=262144)
      for(const [id,wake] of this.taskWaiters) if(message.includes(id)) wake();
    return result;
  }
  webSocketClose(ws,code,reason,clean){ return this.hub?.webSocketClose(ws,code,reason,clean); }
  webSocketError(ws,error){ return this.hub?.webSocketError(ws,error); }
}

export async function workspaceRequest(req,env,id,path,owner,vault=null,verifiedBinding=null,probeProof=null) {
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
  if(!owner && path===probePath && probeProof) headers.set('X-Orch-Remote-Proof',probeProof);
  if(verifiedBinding) headers.set('X-Orch-Live-Binding',verifiedBinding);
  // Do not forward cookies, user-provided internal selectors, or unneeded
  // authorization. Only delegated MCP calls carry a client bearer downstream.
  for (const k of ['Content-Type','Upgrade','Sec-WebSocket-Protocol']) {
    const value=req.headers.get(k); if(value) headers.set(k,value);
  }
  if(owner) {
    headers.set('X-Orch-Owner','verified');
    if(vault) headers.set('X-Orch-Naccount-Vault',vault);
  }
  else if(path==='/mcp') headers.set('Authorization',req.headers.get('Authorization')||'');
  // Bound control requests before DO forwarding. Keep raw JSON bytes: MCP
  // cursors can be valid u64 values outside JS Number's exact integer range.
  let body=req.body;
  if(['POST','PUT'].includes(req.method) && body && !path.startsWith('/v1/looms/') && !path.startsWith('/v1/snapshots/')) {
    const signal=AbortSignal.timeout(10000);
    try {
      const result=await readBoundedBytes(req,signal,path==='/v1/cloud-joins'?1024:2*1024*1024);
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
