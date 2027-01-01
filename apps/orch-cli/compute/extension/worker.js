'use strict';

// Self-contained: Edge serializes this function into an isolated world. Never
// return page content, authorization prompts, cookies or the user's draft.
async function deliver(e) {
  const ag=e.provider==='antigravity_remote';
  function guard(ok) {
    const url=new URL(location.href);
    if(ag && url.searchParams.getAll('tab').length===1 && url.searchParams.get('tab').startsWith('terminal__')) url.searchParams.delete('tab');
    if(!ok || url.href!==e.url || Date.now()>=e.expires) throw Error('blocked');
  }
  const visible=selector=>Array.from(document.querySelectorAll(selector)).filter(el=>el.getClientRects().length && getComputedStyle(el).visibility==='visible');
  const label=el=>(el.getAttribute('aria-label')||el.innerText||'').trim();
  const buttons=()=>visible('button,[role="button"]');
  const button=name=>buttons().filter(el=>label(el)===name);
  const enabled=el=>!el.disabled && el.getAttribute('aria-disabled')!=='true';
  const boxes=()=>visible(ag?'[role="combobox"][aria-label="Message input"][contenteditable="true"]':'textarea[aria-label="Message"]');
  const draft=el=>ag?el.innerText:el.value;
  function idle() {
    guard(!visible('dialog,[role="dialog"],[role="alertdialog"]').length &&
      !visible('h1,h2,h3,h4,[role="heading"]').some(el=>label(el)==='Agent working') &&
      !buttons().some(el=>/^(Stop|Stop generating|Stop agent|Allow once|Allow|Always allow this site|Deny|Approve|\d+ tasks? running)$/i.test(label(el))));
  }
  async function until(fn,limit) {
    const end=Math.min(Date.now()+limit,e.expires);
    while(Date.now()<end) {
      guard(true);
      if(fn()) return;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    throw Error('timeout');
  }
  const resume=()=>ag?button('Resume environment'):[];
  try {
    await until(()=>document.body?.innerText.includes(e.node_id) && (resume().length || boxes().length),e.inspect?85000:30000);
  } catch(err) {if(e.inspect) return 'not_loaded';throw err;}
  // No focus, resume, input or click on a readiness challenge. The host sends
  // no prompt and uses a different nonce for the subsequent one-shot command.
  if(e.inspect) {
    try {idle();} catch {return 'busy';}
    if(boxes().some(el=>draft(el))) return 'draft';
    const controls=resume().length?resume():boxes();
    if(controls.length!==1 || !enabled(controls[0]) || controls[0].readOnly) return 'controls';
    guard(!document.body.innerText.includes(e.nonce));
    return true;
  }
  idle();guard(!document.body.innerText.includes(e.nonce) && boxes().every(el=>!draft(el)));
  if(resume().length) {
    guard(resume().length===1 && enabled(resume()[0]));resume()[0].click();
    await until(()=>!resume().length && boxes().length,45000);
  }
  const box=boxes()[0];
  const verify=()=>{
    idle();guard(document.body.innerText.includes(e.node_id) && boxes().length===1 && boxes()[0]===box && enabled(box) && !box.readOnly);
  };
  verify();guard(!draft(box) && !document.body.innerText.includes(e.nonce));
  box.focus();verify();guard(!draft(box) && document.activeElement===box);
  if(ag) guard(document.execCommand('insertText',false,e.prompt));
  else {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box,e.prompt);
    box.dispatchEvent(new Event('input',{bubbles:true}));
  }
  const send=()=>button(ag?'Send message':'Send');
  await until(()=>{verify();guard(draft(box)===e.prompt);return send().length===1 && enabled(send()[0]);},5000);
  verify();guard(draft(box)===e.prompt && send().length===1 && enabled(send()[0]));
  send()[0].click(); // Never retry a click, even on disconnect or missing receipt.
  await until(()=>boxes().length===1 && !draft(boxes()[0]) && document.body.innerText.includes(e.nonce),15000);
  guard(true);return true;
}

async function dispatch(e,api) {
  const ag=e.provider==='antigravity_remote';
  const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  const prefix=`orch-cloud-${e.provider}-`,suffix=e.node_id.slice(prefix.length);
  if((!ag && e.provider!=='muse_vm') || !e.node_id.startsWith(prefix) || !/^[a-f0-9]{32}-[\w][\w.-]{0,79}$/.test(suffix) ||
    !uuid.test(e.thread) || !uuid.test(e.nonce) || !Number.isSafeInteger(e.expires) || e.expires<=Date.now() || e.expires>Date.now()+120000 ||
    (e.inspect===true ? e.prompt!==undefined : e.inspect!==undefined || typeof e.prompt!=='string' ||
      !e.prompt.startsWith(`Orch 原机重连验收 ${e.nonce}。`) || !e.prompt.includes(e.node_id))) return false;
  const base=ag?`https://antigravity.google.com/remote/${e.thread}`:`https://muse.ai/thread/${e.thread}`;
  if(e.url!==(ag?`${base}?project=${suffix.slice(33)}`:base)) return false;
  const tabs=await api.tabs.query({url:base+'*'});
  if(tabs.length>1) return e.inspect?'duplicate':false;
  // A background tab may never render the conversation. Keep the newly
  // created tab selected in its own unfocused window, not the user's window.
  if(!tabs.length && !e.inspect) return false;
  const tab=tabs[0]??(await api.windows.create({focused:false,url:e.url}))?.tabs?.[0];
  if(!Number.isInteger(tab?.id)) return false;
  while(Date.now()<e.expires) {
    const now=await api.tabs.get(tab.id);
    if(now.frozen || now.discarded) return e.inspect?'frozen':false;
    if(now.status==='complete' && now.url?.startsWith(base) && !now.pendingUrl) {
      const matches=await api.tabs.query({url:base+'*'});
      if(matches.length!==1 || matches[0].id!==tab.id) return e.inspect?'duplicate':false;
      const result=await api.scripting.executeScript({target:{tabId:tab.id},func:deliver,args:[e]});
      if(result.length!==1 || result[0].frameId!==0) return false;
      const value=result[0].result;
      if(e.inspect && ['not_loaded','busy','draft','controls'].includes(value)) return value;
      return value===true;
    }
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  return false;
}

if(typeof chrome!=='undefined') {
  let port,busy=false;
  function connect() {
    if(port) return;
    const p=port=chrome.runtime.connectNative('com.yamiyu.orch');
    p.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;port=null;
      chrome.alarms.create('reconnect',{delayInMinutes:1});
    });
    p.postMessage({edgeProtocol:2});
    p.onMessage.addListener(async e=>{
      if(busy) return;
      busy=true;let result=false;
      try {result=await dispatch(e,chrome);} catch { /* Fail closed. */ }
      finally {busy=false;}
      const receipt={accepted:result===true,thread:e.thread,nonce:e.nonce};
      if(e.inspect && typeof result==='string') receipt.reason=result;
      if(p===port) p.postMessage(receipt);
    });
  }
  chrome.alarms.onAlarm.addListener(a=>{if(a.name==='reconnect') connect();});
  chrome.runtime.onStartup.addListener(connect);
  chrome.runtime.onInstalled.addListener(connect);
  connect();
} else module.exports={deliver,dispatch};
