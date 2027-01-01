'use strict';

const {setTimeout:delay}=require('node:timers/promises');
const {sha,check}=require('./io.cjs');
const {provider,snapshot}=require('./lifecycle.cjs');
const {computeCandidates}=require('../../web/src/compute-plan.cjs');

// Built-in capabilities only. A private operator binding is never an official API.
const capabilities=Object.freeze({
  codex_cloud:Object.freeze({status:'manual_required',adapter:null,reason:'cloud_task_resume_only'}),
  antigravity_remote:Object.freeze({status:'manual_required',adapter:null,reason:'remote_conversation_resume_only'}),
  muse_vm:Object.freeze({status:'manual_required',adapter:null,reason:'manual_secure_vm_session_only'})
});
function coldWake(provider) {
  if(!Object.hasOwn(capabilities,provider)) throw Error('unknown_cloud_provider');
  const value=capabilities[provider];
  return {provider,...value};
}
const opaque=v=>typeof v==='string' && /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,255}$/.test(v);
const claimed=new Map();

// Only an operator can inject a pre-registered driver. Credentials and durable
// cross-process idempotency belong there, not in a project or a compute grant.
function coldController({origin,workspace,inventory,signal},adapter) {
  async function vendorCall(call,timeout,message) {
    const timer=AbortSignal.timeout(timeout),stop=signal?AbortSignal.any([timer,signal]):timer;
    stop.throwIfAborted();
    let cancel;
    const cancelled=new Promise((_,reject)=>{
      cancel=()=>reject(stop.reason);
      stop.addEventListener('abort',cancel,{once:true});
    });
    try {return await Promise.race([call(stop),cancelled]);}
    catch {signal?.throwIfAborted();throw Error(message);}
    finally {stop.removeEventListener('abort',cancel);}
  }
  function registered(pin) {
    return !!adapter && !!provider(pin) && adapter.origin===origin && adapter.workspace===workspace && adapter.node_id===pin &&
      adapter.provider===provider(pin) && opaque(adapter.instance) && typeof adapter.inspect==='function' && typeof adapter.start==='function';
  }
  async function offline(pin) {
    check(provider(pin),'请指定完整云设备编号');
    signal?.throwIfAborted();
    const {state,r,n,unit}=snapshot(await inventory(),pin);
    check(state==='offline' && r.mode==='offline' && !r.intent && !r.session && !r.standbySession &&
      n.online===false && unit.joined===false && unit.status==='offline' && !r.outputs?.some(o=>o.state==='pending') &&
      Number.isSafeInteger(r.seen) && Number.isSafeInteger(n.last_heartbeat_ms) && n.last_heartbeat_ms>0 && n.last_heartbeat_ms<=Date.now(),
      '必须是原机离线且无待回传产物，不能将待命当作冷启动');
    check(r.minutes==null || (Number.isSafeInteger(r.minutes) && r.minutes>=10),'剩余时长不足');
    check(r.cents==null || (Number.isSafeInteger(r.cents) && r.cents>=0),'原机估价无效');
    return {heartbeat:n.last_heartbeat_ms,seen:r.seen,cents:r.cents??null,minutes:r.minutes??null};
  }
  // Observing a reconnect alone cannot establish the power state of the VM.
  async function wait(pin,baseline,started,proof,timeout=120000) {
    const deadline=started+timeout;
    const beats=[];
    let session;
    while(Date.now()<deadline) {
      signal?.throwIfAborted();
      const inv=await inventory(),cur=snapshot(inv,pin),stamp=cur.n.last_heartbeat_ms;
      check(!['reauth','reclaimed','recovering','draining','standby','busy'].includes(cur.state),`恢复中止：${cur.state}`);
      check(!session || (session===cur.session && cur.state==='ready' && stamp>=beats[0]),'恢复期间原启动器或心跳已变更');
      // Welcome updates the timestamp but deliberately reports zero slots.
      const capacity=cur.n.metrics?.max_concurrency;
      if(cur.state==='ready' && Number.isSafeInteger(capacity) && capacity>0 && stamp>baseline.heartbeat &&
          cur.r.seen>baseline.seen && stamp>=started && cur.r.seen>=started) {
        check(typeof cur.session==='string' && /^[a-f0-9]{32}$/.test(cur.session),'没有有效的托管启动器');
        session=cur.session;
        if(!beats.length || stamp>beats[0]) beats.push(stamp);
        if(beats.length===2) {
          const need={pin,scope:'cloud',project:'build',tags:['cpu','rustc','arch:x86_64'],os:'linux'};
          check(computeCandidates(inv,need).length===1 && (cur.r.cents??null)===baseline.cents,'原机资源或估价已变化');
          const vendor=proof?await proof():null;
          signal?.throwIfAborted();
          check(Date.now()<deadline,'原机恢复超时');
          return {origin,node_id:pin,provider:provider(pin),state:'ready',started,beats,launcherHash:sha(session),vendor};
        }
      }
      await delay(Math.min(2500,Math.max(0,deadline-Date.now())),null,{signal});
    }
    throw Error('原机恢复未确认，请核对厂商状态，勿重放');
  }
  async function watchReconnect(pin,notify) {
    const baseline=await offline(pin),started=Date.now();
    notify?.({state:'offline',node_id:pin,started});
    return wait(pin,baseline,started);
  }
  async function coldStart(pin,{approval}={}) {
    check(registered(pin),'未登记匹配的私有冷启动适配器，请由所有者恢复原环境');
    signal?.throwIfAborted();
    const {instance}=adapter;
    const target=Object.freeze({origin,workspace,node_id:pin,provider:provider(pin),instance});
    const inspect=timeout=>vendorCall(s=>adapter.inspect(target,s),timeout,'无法确认厂商实例状态，请核对原机');
    const prior={...await inspect(15000)};
    check(prior?.instance===instance && ['paused','stopped'].includes(prior.state) && opaque(prior.revision) &&
      (prior.operation==null || opaque(prior.operation)),
      '未确认厂商原实例已暂停或停止');
    const quote=prior.startCents??null;
    check(quote===null || (Number.isSafeInteger(quote) && quote>=0),'厂商启动报价无效');
    const baseline=await offline(pin);
    const key=sha(JSON.stringify([target,prior.state,prior.revision]));
    const now=Date.now(),expires=approval===undefined?now+300000:Number(String(approval).split('.')[0]);
    const fingerprint=expires+'.'+sha(JSON.stringify([key,baseline,expires,quote,prior.operation??null]));
    if(approval===undefined) return {origin,node_id:pin,provider:target.provider,instanceHash:sha(instance),
      state:prior.state,cents:baseline.cents,startCents:quote,minutes:baseline.minutes,approval:fingerprint};
    check(approval===fingerprint && Number.isSafeInteger(expires) && expires>now && expires<=now+300000 &&
      registered(pin) && adapter.instance===instance,'冷启动计划已变化，请重新核准');
    signal?.throwIfAborted();
    for(const [k,until] of claimed) if(until<=now) claimed.delete(k);
    check(!claimed.has(key),'原实例已请求启动，请先核对，勿重放');
    claimed.set(key,now+300000);
    const reply={...await vendorCall(s=>adapter.start(target,{revision:prior.revision,state:prior.state,startCents:quote,idempotencyKey:key,signal:s}),
      30000,'厂商启动结果不明，勿重放')};
    check(reply.accepted===true && reply.instance===instance && opaque(reply.operation) && reply.operation!==prior.operation,
      '厂商受理回执不匹配，勿重放');
    return wait(pin,baseline,now,async()=>{
      const live=await inspect(Math.max(1,Math.min(15000,now+120000-Date.now())));
      check(live?.instance===instance && live.state==='running' && live.operation===reply.operation &&
        opaque(live.revision) && live.revision!==prior.revision,'未确认厂商原实例完成本次启动');
      return {source:'private_adapter',from:prior.state,to:'running',instanceHash:sha(instance),operationHash:sha(reply.operation),
        previousRevisionHash:sha(prior.revision),revisionHash:sha(live.revision)};
    });
  }
  return {coldStart,watchReconnect,registered,offline,wait};
}
module.exports={coldWake,coldController,opaque};
