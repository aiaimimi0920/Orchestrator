import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { boot } from './page.mjs';

const task = (task_id='a', state='awaiting_input', stamp=10) => ({
  task_id, state, assigned_node_id:'desk',created_at_ms:1,retry_count:0, req:{title:task_id, payload:{kind:'agent_dispatch',agent:'codex',prompt:'hello'}},
  session:{turn_count:0,last_screen:'frame '+stamp, last_screen_at_ms:stamp}
});
const ack=(action, state='awaiting_input', turn_count=0, overrides={})=>({
  action,target:{task_id:'a',state,created_at_ms:1,assigned_node_id:'desk',session_id:null,pending_question:null,
    attempt:{turn_count,retry_count:0},...overrides}
});
const ok = value => ({ok:true, json:async()=>value});
function inbox(fetch) {
  const {element,document,page}=boot({fetch});
  document.querySelector=selector=>element(selector);
  document.querySelectorAll=()=>[];
  page.setTimeout=fn=>queueMicrotask(fn);
  page.URLSearchParams=URLSearchParams;
  const state=vm.runInContext('state',page);
  Object.assign(state,{token:'test',page:'inbox',opened:'a',detail:task(),synced:true});
  element('reply-input').value='my reply';
  element('reply-input').listeners.get('input')();
  return {element,state,page};
}

for (const action of ['submitReply','pullTerminal','interruptTurn']) {
  test(action+' ignores a late receipt after switching tasks',async()=>{
    const pending=Promise.withResolvers();
    const {element,state,page}=inbox(()=>pending.promise);
    const operation=page[action]('a');
    Object.assign(state,{rev:state.rev+1,opened:'b',detail:task('b')});
    element('reply-input').value='new draft';
    pending.resolve(ok(task('a','dispatched',11)));
    await operation;
    assert.equal(state.detail.task_id,'b');
    assert.equal(element('reply-input').value,'new draft');
    assert.equal(element('notice').textContent,'');
  });
}

test('queued reply preserves edits during the request and does not promise execution',async()=>{
  const pending=Promise.withResolvers();
  const {element,state,page}=inbox(()=>pending.promise);
  state.opened=null;
  const reply=page.submitReply();
  element('reply-input').value='editing again';
  pending.resolve(ok(ack('reply','queued',1)));
  await reply;
  assert.equal(element('reply-input').value,'editing again');
  assert.match(element('notice').textContent,/排队/);
  assert.doesNotMatch(element('notice').textContent,/恢复执行/);
  assert.ok(!page.location.hash);
});

test('mismatched and failed reply receipts do not clear the operator input',async()=>{
  for(const record of [ack('reply','queued',1,{task_id:'other'}),ack('reply','failed',1),ack('reply','unknown',1),
    ack('cancel','queued',1),ack('reply','queued',0),ack('reply','queued',1,{session_id:'foreign'}),
    ack('reply','queued',1,{created_at_ms:2}),ack('reply','queued',1,{assigned_node_id:'other'})]) {
    const {element,page}=inbox(async()=>ok(record));
    await assert.rejects(page.submitReply(),/核对|失败/);
    assert.equal(element('reply-input').value,'my reply');
  }
});

test('a draft stays attached after blur, screen polls and same-turn question replacement',async()=>{
  let sent=0;
  const {element,state,page}=inbox(async()=>{sent++;return ok(ack('reply','queued',1));});
  state.detail=task('a','awaiting_input',42);
  page.drawDetail(state.detail);
  assert.equal(element('reply-submit').disabled,false);
  state.detail.session.pending_question='a different question';
  page.drawDetail(state.detail);
  element('reply-input').value+=' edited';
  element('reply-input').listeners.get('input')();
  assert.equal(element('reply-submit').disabled,true);
  await assert.rejects(page.submitReply(),/不匹配/);
  assert.equal(sent,0);
  assert.equal(element('reply-input').value,'my reply edited');
  assert.equal(element('reply-reuse').hidden,false);
  element('reply-input').focus=()=>{};
  element('reply-reuse').listeners.get('click')();
  assert.equal(sent,0,'reusing draft must not submit it');
  await page.submitReply();
  assert.equal(sent,1);
});

test('a stale action gets one conditional request and no fallback',async()=>{
  let sent=0;
  const {element,page}=inbox(async path=>{
    assert.equal(path,'/v1/tasks/a/turn-action');
    sent++;
    return {ok:false,status:409};
  });
  await assert.rejects(page.submitReply(),/任务已变化/);
  assert.equal(sent,1);
  assert.equal(element('reply-input').value,'my reply');
});

test('a fresh terminal frame from a different attempt never overwrites the displayed turn',async()=>{
  const {state,page}=inbox(async path=>path.endsWith('/turn-action') ? ok(ack('terminal')) :
    ok({...task('a','running',99),retry_count:1}));
  await assert.rejects(page.pullTerminal('a'),/任务轮次已变化/);
  assert.equal(state.detail.session.last_screen_at_ms,10);
});

test('resident release requires confirmation and never claims exit from the POST alone',async()=>{
  const handle='hc1:'+'1'.repeat(32);
  const {element,state,page}=inbox(async(path,init)=>{
    assert.equal(path,'/v1/tasks/a/turn-action');
    assert.equal(JSON.parse(init.body).action.kind,'release');
    return ok(ack('release','succeeded',0,{session_id:handle,resident_release:'requested'}));
  });
  page.clearReply();
  const t=state.detail;
  t.state='succeeded';
  t.req.payload.session_mode='herdr_interactive';
  Object.assign(t.session,{mode:'herdr_interactive',session_id:handle});
  page.drawDetail(t);
  const release=element('[data-action="release"]');
  assert.equal(release.hidden,false);
  page.confirmAction=async()=>null;
  await page.releaseResident('a');
  assert.equal(element('notice').textContent,'');
  page.confirmAction=async()=>({});
  await page.releaseResident('a');
  assert.match(element('notice').textContent,/等待设备确认/);
  t.session.resident_release='requested';
  page.drawDetail(t);
  assert.equal(release.hidden,true);
  assert.equal(element('reply-form').hidden,true);
  assert.equal(element('[data-action="terminal"]').hidden,true);
  assert.match(element('detail-result').textContent,/尚未确认/);
  t.session.resident_release='host_exited';
  page.drawDetail(t);
  assert.match(element('detail-result').textContent,/已确认原驻留宿主退出/);
});

test('terminal read only updates the screen, even on a delayed snapshot',async()=>{
  let calls=0;
  const {element,state,page}=inbox(async path=>path.endsWith('/turn-action') ? ok(ack('terminal')) : ok(task('a','running',++calls<3?10:11)));
  page.drawDetail(state.detail,[{task_id:'child',state:'queued'}]);
  await page.pullTerminal('a');
  assert.equal(element('terminal-screen').textContent,'frame 11');
  assert.match(element('detail-relations').innerHTML,/child/);
  assert.equal(state.detail.state,'awaiting_input');
  assert.equal(state.detail.session.last_screen_at_ms,11);
});

test('unchanged, empty and stale snapshots do not masquerade as fresh data',async()=>{
  let calls=0;
  const {element,state,page}=inbox(async path=>{
    if(path.endsWith('/turn-action')) return ok(ack('terminal'));
    assert.ok(++calls<=5);
    const rec=task('a','running',calls===1?10:9);
    if(calls===2) rec.session={turn_count:0,last_screen:'',last_screen_at_ms:11};
    return ok(rec);
  });
  await page.pullTerminal('a');
  assert.match(element('notice').textContent,/尚未/);
  assert.equal(state.detail.session.last_screen_at_ms,10);
});

test('only agent sessions can be resumed; awaiting tasks can be cancelled',()=>{
  const {element,state,page}=inbox();
  page.drawDetail(state.detail);
  assert.equal(element('[data-action="cancel"]').hidden,false);
  assert.equal(element('reply-form').hidden,false);
  state.detail.req.payload={kind:'build_test',command:'node',args:[]};
  page.drawDetail(state.detail);
  assert.equal(element('reply-form').hidden,true);
});

test('child lookup errors are not displayed as an empty list',async()=>{
  for(const status of [403,500]) {
    const {state,page}=inbox(async path=>path.endsWith('/children')?
      {ok:false,status,text:async()=>'unavailable'}:ok(task()));
    state.initialInbox={counts:[],tasks:[{id:'a'}]};
    await assert.rejects(page.refreshInbox(()=>true),err=>err.status===status);
  }
});
