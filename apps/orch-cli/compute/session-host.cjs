'use strict';

const {check}=require('./io.cjs');

function hasDurable(host) {
  return typeof host?.readThread==='function' && typeof host.sendMessageToThread==='function';
}

// Check before taking an offline claim, then again at the actual send boundary.
async function idleThread(host,thread,signal) {
  check(hasDurable(host),'未配置 durable 原线程宿主');
  const address={hostId:'durable',threadId:thread};
  const timer=AbortSignal.timeout(15000),stop=signal?AbortSignal.any([timer,signal]):timer;
  stop.throwIfAborted();
  let cancel,live;
  try {
    const abort=new Promise((_,reject)=>{cancel=()=>reject(stop.reason);stop.addEventListener('abort',cancel,{once:true});});
    const reply=await Promise.race([host.readThread({...address,includeTurns:false},stop),abort]);
    live=reply?.thread;
  } catch {
    signal?.throwIfAborted();throw Error('无法核对 durable 原线程，未发送');
  } finally {stop.removeEventListener('abort',cancel);}
  check(!stop.aborted && live?.hostId===address.hostId && live.id===thread && live.kind==='codex' && live.status?.type==='idle',
    '原云线程未确认空闲');
  return address;
}

// A trusted host supplies existing authenticated surfaces, never cookies, executable
// paths, browser debug ports, a default thread or permission to create a new one.
function sessionDispatch(host) {
  return async (event,signal)=>{
    const {thread,nonce,prompt,expires,provider}=event;
    function current() {
      signal.throwIfAborted();
      check(Date.now()<expires,'原会话发送窗口已过期');
    }
    current();
    if(provider==='codex_cloud') {
      const address=await idleThread(host,thread,signal);
      current();
      const receipt=await host.sendMessageToThread({...address,prompt},signal);
      check(receipt?.threadId===thread && typeof receipt.turnId==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(receipt.turnId),'未确认原线程受理');
      return {accepted:true,thread,nonce,turnId:receipt.turnId};
    } else {
      check(provider==='antigravity_remote' || provider==='muse_vm','未知会话类型');
      const page=await host.originalPage(event.url,signal);
      await sendOnPage(page,event,current,signal);
    }
    return {accepted:true,thread,nonce};
  };
}

async function sendOnPage(page,event,current,signal) {
  const ag=event.provider==='antigravity_remote';
  const role=(kind,name)=>page.getByRole(kind,{name,exact:true});
  const button=name=>role('button',name);
  const options={timeout:5000,signal};
  const box=ag?role('combobox','Message input'):role('textbox','Message');
  const draft=()=>box.evaluate(el=>el.value??el.innerText);
  const busy=()=>page.getByRole('button',{name:/^(Stop|Stop generating|Stop agent|Allow once|Allow|Always allow this site|Deny|Approve|\d+ tasks? running)$/i}).count();
  async function verifyPage() {
    const u=new URL(await page.url());
    if(ag && u.searchParams.getAll('tab').length===1 && u.searchParams.get('tab').startsWith('terminal__'))
      u.searchParams.delete('tab');
    check(u.href===event.url,'原会话地址已变化');
    current();
  }
  async function idle() {
    await verifyPage();
    check(!await busy() && !await role('heading','Agent working').count() && !await page.getByRole('dialog').count(),'会话运行中或需要授权');
    check(await box.count()===1 && await box.isVisible() && await box.isEnabled(),'缺少唯一可用输入框');
  }
  await verifyPage();
  const resume=button('Resume environment');
  if(ag && await resume.count()===1 && await resume.isVisible()) {
    check(!await busy() && !await role('heading','Agent working').count(),'原环境仍有任务或审批');
    await verifyPage();
    await resume.click(options);
    await resume.waitFor({state:'hidden',timeout:45000,signal});
    await box.waitFor({state:'visible',timeout:30000,signal});
  }
  await idle();
  check(await draft()==='' && !await page.getByText(event.nonce,{exact:false}).count(),'已有草稿或同一请求');
  await verifyPage();
  await box.fill(event.prompt,options);
  await idle();
  const send=button(ag?'Send message':'Send');
  check(await send.count()===1 && await send.isVisible() && await send.isEnabled() && await draft()===event.prompt,'指令未完整填入');
  await verifyPage();
  await send.click(options);
  await send.waitFor({state:'hidden',timeout:10000,signal});
  check(await draft()==='','未确认指令已发送');
  await page.getByText(event.nonce,{exact:false}).first().waitFor({state:'visible',timeout:10000,signal});
  await verifyPage();
}

module.exports={sessionDispatch,hasDurable,idleThread};
