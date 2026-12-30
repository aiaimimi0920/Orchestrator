import {digest,error,json,random,validHandle} from './identity.mjs';
import {grant,realm,session} from './session.mjs';
import {readBoundedJson,readBoundedBytes} from './bounded-body.mjs';
import {evaluationTargets,evaluationApi} from './evaluation-access.mjs';

const projectId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const workspaceId=/^[a-f0-9]{64}$/;
const deny=()=>error('应用未授权。',403),expired=()=>error('应用授权失效。',401);
const validTime=t=>Number.isSafeInteger(t) && t>Date.now() && t<=Date.now()+330000;
const valid=(w,p)=>typeof w==='string' && workspaceId.test(w) && typeof p==='string' && projectId.test(p);

export async function applicationRoute(req,env,cfg,forward) {
  const url=new URL(req.url),h=req.headers,post=req.method==='POST',auth=h.get('Authorization');
  const path=url.pathname.slice('/auth/application'.length);
  if(url.origin!==cfg.origin || (!post && req.method!=='GET') || h.has('Upgrade') ||
    [...h.keys()].some(k=>k.startsWith('x-orch-') && k!=='x-orch-session')) return deny();
  const store=(workspace,op,data)=>grant(env,'applications',realm(cfg)+':'+workspace,'application/'+op,data);
  const body=async()=> (await readBoundedJson(req,AbortSignal.timeout(10000),8192)).value;
  if(['/authorize','/list','/revoke'].includes(path)) {
    if(!post || url.search || auth || h.get('Origin')!==cfg.origin) return deny();
    const s=await session(req,env,cfg);
    if(!s?.expires || s.guard!==h.get('X-Orch-Session')) return deny();
    const v=await body();
    if(path==='/list') return json(await store(s.workspace,'list',{}));
    if(path==='/revoke') {
      if(!valid(s.workspace,v?.project) || !validHandle(v.revision)) return deny();
      return await store(s.workspace,'remove',{project:v.project,revision:v.revision})?json({revoked:true}):error('授权已变化。',409);
    }
    const m=typeof v?.code==='string' && /^app\.(\d{13})\.([\w-]{43})\.([a-f0-9]{64})\.([a-f0-9-]{36})\.([1-9]|1[0-6])\.(.+)$/.exec(v.code);
    if(!m || !validTime(+m[1]) || !valid(m[3],m[4]) || m[3]!==s.workspace || v.scope!=='application' || v.permanent!==true) return deny();
    const targets=evaluationTargets(`eval.${m[1]}.${m[2]}.${m[6]}`);
    if(!targets || targets.some(([node])=>node.startsWith('orch-cloud-'))) return deny();
    const ok=await store(s.workspace,'offer',{project:m[4],until:+m[1],challenge:m[2],limit:+m[5],targets,revision:random()});
    return ok?json({authorized:true,expires:null}):error('请先撤销已有项目授权。',409);
  }
  if(h.has('Origin') || h.has('Cookie') || h.has('X-Orch-Session')) return deny();
  const signal=(revision,op,data)=>grant(env,'wake',realm(cfg)+':'+revision,op,data);
  const publisher=async(w,p,s)=>`orch_wake_${w}.${p}.${await digest('publish:'+s.revision+':'+s.key)}`;
  if(path==='/notify' && post && !url.search) {
    const wake=/^Bearer orch_wake_([a-f0-9]{64})\.([a-f0-9-]{36})\.([\w-]{43})$/.exec(auth??'');
    if(!wake || !valid(wake[1],wake[2])) return deny();
    const s=await store(wake[1],'publisher',{project:wake[2]});
    if(!s?.key || auth!=='Bearer '+await publisher(wake[1],wake[2],s)) return expired();
    await signal(s.revision,'publish',{});
    return json({notified:true});
  }
  if(path==='/exchange' && post && !url.search && !auth) {
    const v=await body();
    if(!valid(v?.workspace,v?.project) || !validHandle(v.proof) || !validTime(v.until) || typeof v.targets!=='string' ||
      !Number.isInteger(v.limit) || v.limit<1 || v.limit>16) return deny();
    const {workspace,project,limit,targets,until,proof}=v;
    const challenge=await digest(`orch-application:${workspace}:${project}:${limit}:${targets}:${cfg.origin}:${until}:${proof}`);
    const token=random(),key=await digest(token);
    const s=await store(workspace,'exchange',{project,key,challenge,until,limit,targets});
    if(!s) return json({pending:true},202);
    return json({scope:'application',workspace,project,limit:s.limit,targets:s.targets,expires:null,
      token:`orch_application_${workspace}.${project}.${token}`});
  }
  const m=/^Bearer orch_application_([a-f0-9]{64})\.([a-f0-9-]{36})\.([\w-]{43})$/.exec(auth??'');
  const download=path==='/objects' && !post && !url.search;
  const finish=path==='/objects/finish' && post && !url.search;
  const ref=(download || finish) && /^Bearer orch_object_([a-f0-9]{64})\.([a-f0-9-]{36})\.([\w-]{43})\.([\w-]{43})$/.exec(auth??'');
  if(ref && valid(ref[1],ref[2])) {
    const name='evaluation/'+await digest(auth);
    const id=h.get('X-Transfer-Id'),range=h.get('Range');
    if((finish || id!==null || range!==null) && !validHandle(id)) return deny();
    if(range!==null && (finish || !/^bytes=(0|[1-9]\d{0,7})-$/.test(range))) return error('Invalid range',416);
    const offset=range?Number(range.slice(6,-1)):0;
    if(!await store(ref[1],finish?'finish':id?'range':'consume',{project:ref[2],revision:ref[3],name,id})) return expired();
    if(finish) return json({finished:true});
    const obj=await env.SNAPSHOT_BUCKET.get(name,range?{range:{offset}}:undefined);
    if(!obj) return expired();
    if(offset>=obj.size) return error('Invalid range',416);
    const headers={'Content-Type':'application/octet-stream','Content-Length':String(obj.size-offset),'Cache-Control':'no-store'};
    if(range) headers['Content-Range']=`bytes ${offset}-${obj.size-1}/${obj.size}`;
    return new Response(obj.body,{status:range?206:200,headers});
  }
  if(!m || !valid(m[1],m[2])) return expired();
  const [,workspace,project,token]=m,key=await digest(token);
  const control=(op,data)=>store(workspace,op,{project,key,...data});
  const s=await control('read');if(!s) return expired();
  const cache=!url.search && /^\/cache\/([a-f0-9]{64})$/.exec(path);
  if(cache) {
    if(!env.SNAPSHOT_BUCKET) return error('Cache offline',503);
    const name='compiled/'+await digest(JSON.stringify([workspace,project,s.revision,cache[1]]));
    if(!post) {
      const obj=await control('lookup',{name}) && await env.SNAPSHOT_BUCKET.get(name);
      return json({value:obj?await obj.text():null});
    }
    const {data,status}=await readBoundedBytes(req,AbortSignal.timeout(8000),90000);
    if(status || !data.length || !/^[\w-]+$/.test(new TextDecoder().decode(data))) return error('Invalid entry',status||400);
    const stored=!!await control('cache',{name});
    if(stored) await env.SNAPSHOT_BUCKET.put(name,data);
    return json({stored});
  }
  if(path==='/session' && !post && !url.search) return json({scope:'application',workspace,project,limit:s.limit,targets:s.targets,expires:null,wake:await publisher(workspace,project,s)});
  if(path==='/watch' && post && !url.search) {
    const v=await body();
    if(!v || (v.cursor!==undefined && !validHandle(v.cursor))) return deny();
    const result=await signal(s.revision,'watch',{cursor:v.cursor});
    return result.busy?error('Too many listeners',429):json(result);
  }
  if(path==='/objects' && post && !url.search) {
    if(!env.SNAPSHOT_BUCKET) return error('对象存储不可用。',503);
    const {data,status}=await readBoundedBytes(req,AbortSignal.timeout(30000),17*1024*1024);
    if(status || !data.length) return error('对象大小无效。',status||400);
    const capability=`orch_object_${workspace}.${project}.${s.revision}.${random()}`;
    const name='evaluation/'+await digest('Bearer '+capability);
    if(!await control('object',{name})) return error('暂存对象已满。',429);
    await env.SNAPSHOT_BUCKET.put(name,data);
    return json({capability,size:data.length});
  }
  return evaluationApi(req,path,url.search,s,(request,target)=>forward(request,workspace,target),
    ([task])=>control('track',{task}),control);
}
