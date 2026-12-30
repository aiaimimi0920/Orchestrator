import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {boot} from './page.mjs';

function setup() {
  const workspace='a'.repeat(64),loomId='loom-'+'b'.repeat(64),code='orch_loom_'+'c'.repeat(48);
  const loom={loomId,enrollmentGeneration:1,bindingVersion:2,label:'Studio'};
  const hosts=['local','otter'].map((hostId,i)=>({hostId,isLocal:i===0,name:`<${hostId}>`,enabled:true,online:true,
    connections:[],apps:i?[{appId:'otter',connected:true,executionState:'idle'}]:[]}));
  const catalog={catalogState:'valid',catalogRevision:3,publishedAtMs:Date.now(),hosts};
  const targets=hosts.map((h,i)=>({id:'loom-'+String(i).repeat(64),epoch:'e'.repeat(64),node_id:'orch-loom-'+String(i).repeat(64),
    loom_id:loomId,host_id:h.hostId,enrollment_generation:1,binding_version:2,catalog_revision:3,available:true,
    expires_at:Date.now()+300000,compute_until:Date.now()+60000}));
  const calls=[];
  const {page,element}=boot({fetch:async(path,opts)=>{
    calls.push([path,JSON.parse(opts.body)]);
    return Response.json({node_id:targets[1].node_id,pairing_code:code,expires_at_ms:Date.now()+120000});
  }});
  for(const file of ['resources','builds','compute-pool'])
    vm.runInContext(readFileSync(new URL(`../src/${file}.js`,import.meta.url),'utf8'),page);
  const nodes=[{node_id:loomId,online:true,workspaces:[]}];
  Object.assign(vm.runInContext('state',page),{page:'pool',mode:'naccount',account:{workspace,guard:'session'},
    builds:{resources:[],jobs:[],nodes,loom_targets:targets,looms:[{loom,catalog}]}});
  page.location.origin='https://example.test';
  const dialog=element('pool-enroll');
  dialog.showModal=()=>{dialog.open=true;}; dialog.close=()=>{dialog.open=false;};
  element('build-add').reset=()=>{};
  const render=()=>{page.renderPool();return element('build-resources').innerHTML;};
  return {page,element,nodes,targets,code,calls,render,workspace};
}

test('Loom pairing binds a catalog target and keeps the one-time code out of commands',async()=>{
  const {page,element,targets,code,calls,render,workspace}=setup();
  const table=render();
  assert.equal(table.match(/pair_loom/g)?.length,2);
  assert.match(table,/&lt;otter&gt;/); assert.doesNotMatch(table,/<otter>|pool-compose/);
  const {id,epoch,node_id}=targets[1];
  await page.buildAction(id,'pair_loom');
  assert.deepEqual(calls,[['/v1/builds',{action:'pair_loom',id,epoch}]]);
  const command=element('loom-command').textContent;
  assert.ok(command.includes(`/w/${workspace}`) && command.includes(`--node-id ${node_id}`));
  assert.match(command,/--pair-code -$/); assert.ok(!command.includes(code));
  assert.equal(element('loom-pair-secret').textContent,code);
  page.closeEnrollment(); assert.equal(element('loom-pair-secret').textContent,'');
  targets[1].compute_until=Date.now()-1;
  await assert.rejects(page.buildAction(id,'pair_loom'),/目录已过期/);
  assert.equal(calls.length,1);
});

test('Loom host delegates installation to the local admin; browser obtains no code',async()=>{
  const {page,element,targets,calls}=setup();
  await page.buildAction(targets[0].id,'pair_loom');
  assert.deepEqual(calls,[]);
  assert.match(element('loom-executor-name').textContent,/Loom 设置 → 网络 → Orch 本机计算/);
  assert.equal(element('loom-command').textContent,'loom orch enable "<项目父目录>"');
  assert.equal(element('loom-pair-secret').textContent,'');
  assert.equal(element('loom-pair-output').hidden,true);
});

test('Otter setup defaults to the Loom admin, not an Internet pairing code',async()=>{
  const {page,element,targets,calls,render}=setup();
  const row=render().split('<article class="pool-unit">').find(html=>html.includes('&lt;otter&gt;'));
  assert.match(row,/data-value="otter_compute">接入计算[\s\S]*class="pool-detail" hidden[\s\S]*data-value="pair_loom">手工配对（仅命令）/);
  await page.buildAction(targets[1].id,'otter_compute');
  assert.match(element('loom-executor-name').textContent,/Loom 主机.*Otter 设备计算/);
  assert.equal(element('loom-command').textContent,'loom orch otter-enable "otter"');
  assert.equal(element('loom-pair-output').hidden,true);
  assert.equal(element('loom-pair-secret').textContent,'');
  page.closeEnrollment();
  await assert.rejects(page.buildAction(targets[0].id,'otter_compute'),/Otter/);
  const child=vm.runInContext('state',page).builds.looms[0].catalog.hosts[1];
  child.apps[0].connected=false;
  await assert.rejects(page.buildAction(targets[1].id,'otter_compute'),/Otter/);
  child.apps[0].connected=true;
  child.hostId=targets[1].host_id='unsafe";echo';
  await assert.rejects(page.buildAction(targets[1].id,'otter_compute'),/Otter/);
  assert.equal(element('loom-command').textContent,'');
  assert.deepEqual(calls,[]);
});

const managedTags=i=>i?['loom-managed-v1','loom-otter-v1']:['loom-managed-v1'];

test('an unmanaged child cannot opt into artifacts or Herdr with capability labels alone',()=>{
  const {page,element,targets}=setup(),{node_id}=targets[1];
  const tags=['loom-otter-v1','loom-output-v1','loom-bundle-v1','herdr:v1:agent:codex:build'];
  vm.runInContext('state',page).nodes=[{node_id,tags,workspaces:[{project_id:'build'}]}];
  for(const [id,value] of Object.entries({'pinned-node':node_id,kind:'build_test',proj:'build',title:'compile',cmd:'rustc',args:'lib.rs\n-o\nout.obj'})) element('task-'+id).value=value;
  page.changeKind();
  assert.equal(page.composeRequest().requires_approval,true);
  for(const id of ['loom-output','loom-bundle']) {
    assert.equal(element(id+'-field').hidden,true);
    element(id).checked=true;assert.throws(()=>page.composeRequest(),/受管设备/);element(id).checked=false;
  }
  element('task-kind').value='agent_codex';element('task-prompt').value='review';
  element('task-session-mode').value='herdr_interactive';
  assert.throws(()=>page.composeRequest(),/已授权的 Loom 驻留终端/);
});

test('Loom control, catalog and executors merge into exactly two separately pinned units',()=>{
  const {nodes,targets,render,page,element}=setup();
  for(const [i,{node_id}] of targets.entries()) nodes.push({node_id,tags:managedTags(i),online:true,os:'Windows',workspaces:[{project_id:'build'}],
    metrics:{max_concurrency:1,active_tasks:0,free_disk_gib:10}});
  const table=render();
  assert.equal(table.match(/class="pool-unit"/g)?.length,2);
  assert.doesNotMatch(table,/pair_loom|otter_compute|Loom 直连/);
  assert.match(table,/Otter 计算/);
  page.enrollmentLoomDevices();
  assert.match(element('pool-loom-device').innerHTML,/&lt;otter&gt; · Studio · Otter 计算/);
  for(const {node_id} of targets) assert.ok(table.includes(`data-action="pool-compose" data-id="${node_id}"`));
  nodes.at(-1).tags=[];
  assert.match(render(),/手工配对/);
  assert.doesNotMatch(render(),/Otter 计算/);
  targets[1].available=false;
  assert.equal(render().match(/pool-compose/g)?.length,1);
  targets[0].compute_until=Date.now()-1;
  assert.doesNotMatch(render(),/pool-compose/);
});

for(const [i,device] of ['Loom','Otter'].entries()) {
test(`${device} managed build output is explicit, visible on approval and independent of cloud launch`,()=>{
  const {page,element,targets}=setup();
  const {node_id}=targets[i];
  for(const [id,value] of Object.entries({'pinned-node':node_id,kind:'build_test',proj:'build',title:'compile',cmd:'C:\\bin\\rustc.exe',args:'lib.rs\n-o\nout.obj'})) element('task-'+id).value=value;
  page.changeKind();assert.equal(element('loom-output-field').hidden,true);
  vm.runInContext('state',page).nodes=[{node_id,tags:[...managedTags(i),'loom-output-v1'],workspaces:[{project_id:'build'}]}];
  page.syncLoomOutput();assert.equal(element('loom-output-field').hidden,false);
  assert.equal(page.composeRequest().required_tags,undefined);
  element('loom-output').checked=true;
  const req=page.composeRequest();
  assert.deepEqual([...req.required_tags],['loom-output-v1']);assert.equal(req.requires_approval,true);
  const task={task_id:'one',req,state:'succeeded'};
  assert.ok(page.canReturnOutput(task));assert.match(page.outputControl(task),/下载 out.obj/);
  assert.doesNotMatch(page.outputControl(task),/output-collect/);
  element('task-args').value='lib.rs\n-o\n../other';assert.throws(()=>page.composeRequest());
  element('loom-bundle').checked=true;
  vm.runInContext('state',page).nodes[0].tags.push('loom-bundle-v1');
  assert.throws(()=>page.composeRequest(),/只能选择一项/);
  element('loom-output').checked=false;
  element('task-cmd').value='make';element('task-args').value='dist';
  const bundle=page.composeRequest();
  assert.deepEqual([...bundle.required_tags],['loom-bundle-v1']);
  assert.ok(page.canReturnOutput({...task,req:bundle}));
  assert.match(page.outputControl({...task,req:bundle}),/下载 orch-out.zip/);
  element('task-pinned-node').value=targets[1-i].node_id;page.changeKind();
  assert.equal(element('loom-bundle').checked,false);
  assert.equal(element('loom-output').checked,false);assert.ok(element('loom-output-field').hidden);
});

test(`only project-enabled managed ${device} nodes accept approved Codex resident requests`,()=>{
  const {page,element,targets}=setup();
  const {node_id}=targets[i],tags=[...managedTags(i),'herdr:v1:agent:codex:demo'];
  vm.runInContext('state',page).nodes=[{node_id,tags,workspaces:[{project_id:'demo'}]}];
  for(const [id,value] of Object.entries({'pinned-node':node_id,kind:'agent_codex',proj:'demo',title:'check',prompt:'review','session-mode':'herdr_interactive'})) element('task-'+id).value=value;
  const req=page.composeRequest();assert.equal(req.requires_approval,true);assert.equal(req.max_retries,0);
  element('task-role-template').value='implementer';assert.throws(()=>page.composeRequest(),/只读/);
  tags.push('herdr:write:v1:agent:codex:other');assert.throws(()=>page.composeRequest(),/只读/);
  tags.pop();tags.push('herdr:write:v1:agent:codex:demo');
  assert.equal(page.composeRequest().payload.role_template,'implementer');
  tags.pop();element('task-role-template').value='';
  element('task-session-mode').value='headless_resume';assert.throws(()=>page.composeRequest());
  element('task-session-mode').value='herdr_interactive';tags.pop();assert.throws(()=>page.composeRequest());
});
}
