import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { boot } from './page.mjs';

const ok=value=>({ok:true,json:async()=>value});
const record={task_id:'task_1',state:'queued',req:{title:'原任务',affinity:'prefer_local',
  parent_task_id:'parent',depends_on:['prior'],max_retries:2,retry_on_disconnect:true,
  payload:{kind:'build_test',command:'cargo',args:['test'],env:{}}}};
function compose(fetch) {
  const {element,page}=boot({fetch});
  page.structuredClone=structuredClone;
  page.crypto=crypto;
  const state=vm.runInContext('state',page);
  Object.assign(state,{token:'test',page:'compose'});
  const form=element('task-form');
  const fields=['task-title','task-cmd','task-kind','task-args','task-approval'];
  form.elements=fields.map(element);
  form.reset=()=>{ for(const el of form.elements) el.value=''; };
  form.querySelector=()=>({});
  element('task-kind').querySelector=()=>null;
  element('task-kind').options=[{value:'build_test'}];
  element('task-kind').value='build_test';
  element('task-title').value=record.req.title;
  element('task-cmd').value='cargo';
  page.refreshAll=async()=>{};
  return {page,element,state};
}

test('resident mode requires an approved local project and never falls back to headless',()=>{
  const {page,element}=compose();
  element('task-kind').value='agent_codex';
  element('task-prompt').value='只读审查';
  element('task-session-mode').value='herdr_interactive';
  page.changeKind();
  assert.equal(element('task-approval').disabled,true);
  assert.throws(()=>page.composeRequest(),/项目 ID/);
  element('task-proj').value='demo';
  const spec=page.composeRequest();
  assert.equal(spec.payload.session_mode,'herdr_interactive');
  assert.equal(spec.requires_approval,true);
  assert.equal(spec.max_retries,0);
  element('task-role-template').value='implementer';
  assert.throws(()=>page.composeRequest(),/只读/);
  element('task-session-mode').value='headless_resume';
  page.changeKind();
  assert.equal(element('task-approval').disabled,false);
  assert.equal(element('task-approval').checked,false);
});

test('slow dispatch leaves new draft and route intact',async()=>{
  const pending=Promise.withResolvers();
  const {page,element,state}=compose(()=>pending.promise);
  const submit=page.submitTask();
  element('task-title').value='新草稿';
  pending.resolve(ok({key:state.pendingSubmission.key,created:true,task:record}));
  await submit;
  assert.equal(element('task-title').value,'新草稿');
  assert.ok(!page.location.hash);
  assert.match(element('notice').textContent,/task_1/);
});

test('bad receipt and proxy timeout never clear the draft or encourage replay',async()=>{
  for(const response of [{ok:false,status:504,text:async()=>'timeout'},ok({}),ok({...record,state:'other'}),ok({...record,task_id:' '})]) {
    let writes=0;
    const {page,element}=compose(async()=>{writes++;return response;});
    await page.guarded(null,page.submitTask);
    assert.equal(writes,1);
    assert.match(element('notice').textContent,/核对.*不要重复提交/);
    assert.equal(element('task-title').value,record.req.title);
    assert.ok(!page.location.hash);
  }
});

test('a lost write keeps one key, an edited draft cannot silently become a second task',async()=>{
  const calls=[];
  const {page,element,state}=compose(async(url,init)=>{
    assert.equal(url,'/v1/task-submissions');
    const body=JSON.parse(init.body);
    calls.push(body);
    if(calls.length===1) return new Response(null,{status:504});
    return Response.json({key:body.key,created:false,task:record});
  });
  await page.guarded(null,page.submitTask);
  assert.match(calls[0].key,/^[a-f0-9]{32}$/);
  assert.equal(element('pending-submission').hidden,false);
  element('task-title').value='别的任务';
  await page.guarded(null,page.submitTask);
  assert.equal(calls.length,1);
  assert.match(element('notice').textContent,/未发送/);
  element('task-title').value=record.req.title;
  await page.guarded(null,page.submitTask);
  assert.deepEqual(calls[1],calls[0]);
  assert.equal(state.pendingSubmission,null);
  assert.equal(element('pending-submission').hidden,true);
  assert.match(element('notice').textContent,/已核对原任务/);
  element('task-title').value=record.req.title;
  element('task-kind').value='build_test';element('task-cmd').value='cargo';
  await page.guarded(null,page.submitTask);
  assert.notEqual(calls[2].key,calls[0].key);
});

test('only an opaque key survives refresh; a wrong workspace or receipt cannot resolve it',async()=>{
  let marker=null;
  const calls=[];
  const {page,state,element}=compose(async(_,init)=>{
    const body=JSON.parse(init.body);calls.push(body);
    if(calls.length===2) return new Response(null,{status:404});
    return Response.json({key:calls.length===1?'unrelated':body.key,created:false,task:record});
  });
  page.sessionStorage={getItem:()=>marker,setItem:(_,v)=>{marker=v;},removeItem:()=>{marker=null;}};
  state.account={workspace:'a',guard:'test'};
  await page.guarded(null,page.submitTask);
  assert.deepEqual(JSON.parse(marker),{workspace:'a',key:calls[0].key});
  assert.equal(page.storedSubmission('b'),null);
  page.trackSubmission(page.storedSubmission('a'));
  await page.guarded(null,page.submitTask);
  assert.equal(calls.length,1);
  await page.guarded(null,page.lookupSubmission);
  assert.match(element('notice').textContent,/在途/);
  assert.ok(marker);
  await page.guarded(null,page.lookupSubmission);
  assert.deepEqual(calls[1],{action:'lookup',key:calls[0].key});
  assert.deepEqual(calls[2],calls[1]);
  assert.equal(marker,null);
  assert.equal(element('task-title').value,record.req.title);
});

test('a rejected first submission can be corrected; legacy server is never retried unkeyed',async()=>{
  for(const status of [422,404]) {
    const calls=[];
    const {state,page}=compose(async url=>{calls.push(url);return new Response(null,{status});});
    await page.guarded(null,page.submitTask);
    assert.deepEqual(calls,['/v1/task-submissions']);
    assert.equal(!!state.pendingSubmission,status===404);
  }
});

test('DAG and task share one pending slot; a lost DAG can only be retried unchanged or looked up',async()=>{
  const calls=[];
  let saved=null;
  const {page,state,element}=compose(async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push({url,body});
    if(calls.length===1) return new Response(null,{status:504});
    const tasks=['rustc','cargo'].map((command,i)=>({task_id:i?'b':'a',workflow_id:'w',state:i?'blocked_by_dependencies':'queued',
      req:{payload:{command},depends_on:i?['a']:[]}}));
    if(calls.length===2) tasks[1].workflow_id='other';
    if(calls.length===3) tasks[1].req.depends_on=[];
    return Response.json({key:body.key,created:false,workflow:{
      workflow_id:'w',workflow_name:'工具链检查',step_task_ids:{rustc:'a',cargo:'b'},tasks}});
  });
  page.sessionStorage={getItem:()=>saved,setItem:(_,v)=>{saved=v;},removeItem:()=>{saved=null;}};
  page.confirmAction=async()=>true;
  await page.guarded(null,page.submitDag);
  const {key,workflow}=calls[0].body;
  assert.deepEqual(JSON.parse(saved),{workspace:'local-admin',key,kind:'workflow'});
  assert.ok(workflow.steps.every(s=>s.task.max_retries===0 && !s.task.retry_on_disconnect));
  await page.guarded(null,page.submitTask);
  element('task-proj').value='changed';
  await page.guarded(null,page.submitDag);
  assert.equal(calls.length,1);
  element('task-proj').value='';
  await page.guarded(null,page.submitDag);
  assert.deepEqual(calls[1],calls[0]);
  assert.match(element('notice').textContent,/不匹配/);
  page.trackSubmission(page.storedSubmission('local-admin'));
  await page.guarded(null,page.submitDag);
  assert.equal(calls.length,2);
  await page.guarded(null,page.lookupSubmission);
  assert.match(element('notice').textContent,/不匹配/);
  assert.ok(saved);
  await page.guarded(null,page.lookupSubmission);
  assert.deepEqual(calls[3].body,{action:'lookup',key});
  assert.ok(calls.every(c=>c.url==='/v1/workflow-submissions'));
  assert.equal(saved,null);
  assert.equal(state.pendingSubmission,null);
  assert.equal(element('task-title').value,record.req.title);
  assert.match(element('notice').textContent,/已核对原工作流/);
});

test('copied task shows inherited links and retries; new tasks do not replay',()=>{
  const {page,element}=compose();
  assert.equal(page.composeRequest().max_retries,0);
  assert.equal(page.composeRequest().retry_on_disconnect,false);
  page.fillClone(record);
  assert.match(element('clone-note').textContent,/parent.*prior/);
  assert.equal(page.composeRequest().parent_task_id,null);
  assert.equal(page.composeRequest().depends_on[0],'prior');
  assert.equal(page.composeRequest().max_retries,2);
  element('keep-parent').checked=true;
  element('keep-deps').checked=false;
  element('keep-retries').checked=false;
  const r=page.composeRequest();
  assert.equal(r.parent_task_id,'parent');
  assert.equal(r.depends_on.length,0);
  assert.equal(r.max_retries,0);
  assert.equal(r.retry_on_disconnect,false);
  assert.equal(record.req.depends_on.length,1);
});

test('easyemail app_action parses JSON params and settings send-approval switch persists cleanly',async()=>{
  const requests=[];
  const {page,element}=compose(async(url,init)=>{
    requests.push({url,method:init.method,body:init.body?JSON.parse(init.body):null});
    return Response.json({require_send_approval:true});
  });
  element('task-kind').value='app_easyemail';
  element('task-action').value='send_email';
  element('task-app-params').value='bad json';
  page.changeKind();
  assert.throws(()=>page.composeRequest(),/JSON 对象/);
  element('task-app-params').value='{"sourceKind":"normal_account","sourceId":"acc_1","to":["u@example.com"],"subject":"Hi"}';
  const spec=page.composeRequest();
  assert.equal(spec.payload.kind,'app_action');
  assert.equal(spec.payload.app_id,'easyemail');
  assert.equal(spec.payload.action,'send_email');
  assert.deepEqual([...spec.payload.params.to],['u@example.com']);
  assert.equal(spec.requires_approval,false);

  element('require-send-approval').checked=true;
  await page.saveSendApproval();
  assert.equal(requests[0].url,'/v1/settings');
  assert.equal(requests[0].method,'PUT');
  assert.deepEqual(requests[0].body,{require_send_approval:true});
  assert.equal(element('require-send-approval').checked,true);
});
