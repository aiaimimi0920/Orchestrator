import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {setup,importFixture} from './builds-fixture.mjs';

test('compute pool owns its top-level navigation, and existing bookmarks resolve to it',()=>{
  const {page}=setup();
  for(const hash of ['#pool','#resources/builds']) {
    page.location.hash=hash;
    assert.equal(page.routeInfo().root,'pool');
  }
  page.location.hash='#resources/nodes';
  assert.equal(page.routeInfo().root,'resources');
  const html=readFileSync(new URL('../dist/index.html',import.meta.url),'utf8').split('<script id="console-app">')[0];
  assert.match(html,/href="#pool" data-nav="pool"[^>]*title="计算单元池"/);
  assert.match(html,/id="page-pool" data-page="pool" hidden=""/);
  const add=html.match(/<button [^>]*id="pool-open"[^>]*>.*?<\/button>/)?.[0];
  assert.match(add,/data-action="pool-add".*n-button--primary.*＋ 添加单元/);
  assert.match(add,/aria-haspopup="dialog"/);
  const modal=html.match(/<dialog id="pool-enroll"[\s\S]*?<\/dialog>/)?.[0];
  assert.match(modal,/aria-labelledby="pool-enroll-title"[\s\S]*<form id="build-add"/);
  assert.match(modal,/id="pool-enroll-error" role="alert"/);
  assert.match(modal,/<option value="loom">Loom · 同账号设备集群<\/option>/);
  assert.match(modal,/<option value="local">自由设备<\/option>/);
  assert.match(modal,/id="pool-method-orch"[^>]*>orch配对[\s\S]*id="pool-method-ssh"[^>]*>ssh配对/);
  assert.doesNotMatch(html,/id="(?:sync-time|topbar-theme-btn)"/);
  assert.doesNotMatch(html,/data-action="(?:pool-fold|pool-providers|build-client)"|id="pool-catalog"/);
  assert.doesNotMatch(html,/id="pool-(?:looms|history|job-count|job-filter)"|构建记录/);
  assert.match(html,/data-resource="mcp"[\s\S]*外部 AI 授权/);
  assert.doesNotMatch(html,/data-resource(-tab)?="builds"/);
});

test('adding a unit uses the same modal for toolbar and provider, preserving input on error',async()=>{
  const {page,state,element}=setup(async(path,opts)=>{
    assert.equal(path,'/v1/builds'); assert.equal(opts.method,'POST');
    assert.deepEqual(JSON.parse(opts.body),{action:'add',provider:'codex_cloud',name:'vm',environment:'demo'});
    return Response.json({});
  });
  Object.assign(state,{mode:'local-admin',token:'local'});
  const modal=element('pool-enroll'),provider=element('build-provider'),name=element('build-name');
  let focused;
  modal.showModal=()=>{modal.open=true;}; modal.close=()=>{modal.open=false;};
  provider.focus=()=>{focused=provider;}; name.focus=()=>{focused=name;};
  element('build-add').reset=()=>{provider.value='codex_cloud'; name.value='';};
  page.refreshAll=()=>{};
  page.poolAction({dataset:{action:'pool-add',id:'muse_vm'}});
  assert.equal(modal.open,true); assert.equal(provider.value,'muse_vm'); assert.equal(focused,name);
  assert.equal(element('pool-entry-muse_vm').hidden,false);
  assert.equal(element('pool-entry-codex_cloud').hidden,true);
  name.value='fixture';
  await page.guarded(null,async()=>page.validation('环境标识无效'));
  assert.equal(element('pool-enroll-error').textContent,'环境标识无效');
  assert.equal(modal.open,true); assert.equal(name.value,'fixture');
  page.poolAction({dataset:{action:'pool-cancel'}});
  assert.equal(modal.open,false); assert.equal(element('pool-enroll-error').hidden,true);
  page.poolAction({dataset:{action:'pool-add'}});
  assert.equal(modal.open,true); assert.equal(focused,provider); assert.equal(provider.value,'codex_cloud');
  assert.equal(element('pool-entry-muse_vm').hidden,true);
  assert.equal(element('pool-entry-codex_cloud').hidden,false);
  assert.equal(name.value,'');
  name.value='vm'; element('build-env').value='demo';
  await page.addBuild();
  assert.equal(modal.open,false);
});

test('public cloud enrollment binds workspace and waits for authenticated capacity, not manual imports',async()=>{
  const workspace='a'.repeat(64),code='orch_cloud_'+'e'.repeat(48);
  for(const provider of ['codex_cloud','antigravity_remote','muse_vm']) {
    const {page,state,element,modal,cloud_imports}=importFixture(async(path,options)=>{
      assert.equal(path,'/v1/builds');
      assert.deepEqual(JSON.parse(options.body),{action:'pair_cloud',provider,key:p.key,environment});
      return Response.json({node_id,pairing_code:code,expires_at_ms:Date.now()+600000});
    });
    const p=cloud_imports.find(c=>c.provider===provider),environment=provider==='antigravity_remote'?'my-project':p.environment;
    const node_id=`orch-cloud-${provider}-${'d'.repeat(32)}-${environment}`;
    Object.assign(page,{setTimeout:()=>1,clearTimeout:()=>{}});
    page.location.origin='https://example.test';
    Object.assign(state,{mode:'naccount',account:{workspace,guard:'test-guard'},token:''});
    state.builds.cloud_nodes=[];
    state.builds.resources=[{...p,id:'old',connected:true,accepting_requests:true}];
    page.renderPool();
    assert.match(element('pool-states').innerHTML,/全部<span>0/);
    assert.doesNotMatch(element('build-resources').innerHTML,/pool-import/);
    if(provider==='antigravity_remote') {
      page.poolAction({dataset:{action:'pool-add',id:provider}});
      assert.equal(element('pool-submit').textContent,'生成接入命令');
      element('pool-project').value='my-project';
      await page.submitEnrollment();
    } else await page.poolAction({dataset:{action:'pool-connect',id:provider}});
    assert.equal(modal.open,true); assert.equal(element('cloud-pair-secret').textContent,code);
    const cmd=element('cloud-command').textContent;
    assert.ok(cmd.includes(`--hub 'https://example.test/w/${workspace}'`));
    assert.match(cmd,/--pair-code -/); assert.doesNotMatch(cmd,/orch_cloud_|test-guard|127\.0\.0\.1/);
    const c={node_id,provider,environment,status:'pending',joined:false};
    state.builds.cloud_nodes=[c];
    state.builds.nodes=[{node_id,display_name:node_id,online:true,workspaces:[{project_id:'build'}],metrics:{max_concurrency:2,active_tasks:0}}];
    page.checkCloudJoin(); page.renderPool();
    assert.equal(modal.open,true); assert.equal(element('cloud-pair-secret').textContent,'');
    assert.match(element('pool-states').innerHTML,/可用<span>0/);
    Object.assign(c,{status:'ready',joined:true}); page.checkCloudJoin(); page.renderPool();
    assert.equal(modal.open,false); assert.equal(element('cloud-command').textContent,'');
    assert.match(element('notice').textContent,/已加入计算单元池/);
    assert.match(element('pool-states').innerHTML,/全部<span>1[\s\S]*可用<span>1/);
    assert.match(element('build-resources').innerHTML,/orch 直连[\s\S]*pool-compose/);
    Object.assign(c,{status:'offline',joined:false}); page.renderPool();
    assert.match(element('pool-states').innerHTML,/可用<span>0/);
    assert.doesNotMatch(element('build-resources').innerHTML,/pool-compose/);
  }
});

test('packaged edge starts only a public installer, confirms the device separately and supports reconnect',async()=>{
  const assets={node:'a'.repeat(64),bootstrap:'b'.repeat(64)},workspace='f'.repeat(64);
  for(const provider of ['codex_cloud','antigravity_remote','muse_vm']) {
    const actions=[];
    const {page,state,element,modal,cloud_imports}=importFixture(async(path,options)=>{
      assert.equal(path,'/v1/cloud-joins');
      const body=JSON.parse(options.body);actions.push(body.action);
      if(body.action==='start') {
        assert.deepEqual(body,{action:'start',provider,key:p.key,environment});
        return Response.json({node_id,assets,expires_at_ms:Date.now()+600000});
      }
      assert.deepEqual(body,{action:'approve',node_id,pin:'01234567'});
      return Response.json({approved:true});
    });
    const p=cloud_imports.find(c=>c.provider===provider),environment=provider==='antigravity_remote'?'my-project':p.environment;
    const node_id=`orch-cloud-${provider}-${'d'.repeat(32)}-${environment}`;
    Object.assign(page,{setTimeout:()=>1,clearTimeout:()=>{}}); page.location.origin='https://example.test';
    Object.assign(state,{mode:'naccount',account:{workspace,guard:'test-guard',cloudLaunch:assets},token:''});
    state.builds.cloud_nodes=[]; page.renderPool();
    assert.equal(element('build-resources').innerHTML.match(/data-action="pool-connect"/g).length,3);
    await page.poolAction({dataset:{action:'pool-connect',id:provider}});
    if(provider==='antigravity_remote') {
      assert.deepEqual(actions,[]); element('pool-project').value=environment; await page.submitEnrollment();
    }
    const cmd=element('cloud-command').textContent;
    assert.ok(cmd.includes('/orch-launch-'+assets.bootstrap) && cmd.includes('/w/'+workspace));
    assert.match(cmd,/sha256sum -c -[\s\S]*python3 -I/);
    assert.ok(cmd.includes('unsafe temporary home') && cmd.includes('[ ! -L "$home" ]'));
    assert.doesNotMatch(cmd,/orch_cloud_|test-guard|--pair-code|01234567/);
    assert.equal(element('cloud-pair-output').hidden,true);
    assert.equal(element('cloud-pin-wrap').hidden,false);
    element('cloud-pin').value='invalid'; await page.submitEnrollment();
    assert.deepEqual(actions,['start']);
    element('cloud-pin').value='01234567'; await page.submitEnrollment();
    assert.deepEqual(actions,['start','approve']);
    assert.equal(element('cloud-pin').value,''); assert.equal(modal.open,true);
    assert.doesNotMatch(element('notice').textContent,/已加入/);
    const c={node_id,provider,environment,status:'ready',joined:true};
    state.builds.cloud_nodes=[c];
    state.builds.nodes=[{node_id,display_name:node_id,online:true,workspaces:[{project_id:'build'}],metrics:{max_concurrency:1,active_tasks:0}}];
    page.checkCloudJoin(); assert.equal(modal.open,false);
    assert.match(element('notice').textContent,/已加入/);
    Object.assign(c,{status:'offline',joined:false});state.builds.nodes[0].online=false;page.renderPool();
    assert.match(element('build-resources').innerHTML,/pool-rejoin[^>]*>复制重连命令/);
    assert.equal(element('build-resources').innerHTML.includes('pool-codex-resume'),provider==='codex_cloud');
    assert.doesNotMatch(element('build-resources').innerHTML,/orch-launch-/);
    assert.throws(()=>page.cloudLaunchCommand('x',node_id,{...assets,node:';echo bad'}),/校验/);
    assert.throws(()=>page.cloudLaunchCommand('x',node_id+"'",assets),/标识/);
  }
});

test('cold recovery preserves node and project, never treats an offline registration as approval',async()=>{
  const attempt=crypto.randomUUID(),workspace='e'.repeat(64),cloudLaunch={node:'c'.repeat(64),bootstrap:'b'.repeat(64)};
  for(const provider of ['codex_cloud','antigravity_remote','muse_vm']) {
    const environment=provider==='antigravity_remote'?'project-test':'default';
    const node_id=`orch-cloud-${provider}-${'d'.repeat(32)}-${environment}`;
    const calls=[],recovering=provider==='muse_vm',action=recovering?'continue_recovery':'recover';
    const {page,element,state,modal}=importFixture(async(path,options)=>{
      if(path==='/auth/session') return Response.json({mode:'naccount',configured:true,session:{workspace,guard:'guard-test',cloudLaunch}});
      assert.equal(path,'/v1/cloud-control');
      const body=JSON.parse(options.body);calls.push(body.action);
      if(body.action===action) {
        assert.deepEqual(body,{action,node_id});
        return Response.json({attempt,expires_at_ms:Date.now()+600000,claimed:recovering,approved:false});
      }
      assert.deepEqual(body,{action:'confirm_recovery',node_id,attempt,pin:'00112233'});
      return Response.json({approved:true});
    });
    const c={node_id,provider,environment,status:'offline',joined:false};
    const n={node_id,online:false,workspaces:[{project_id:'build'}],metrics:{max_concurrency:1,active_tasks:0}};
    Object.assign(page,{setTimeout:()=>1,clearTimeout:()=>{},confirmAction:async()=>true});
    Object.assign(state,{mode:'naccount',account:{workspace,guard:'guard-test',cloudLaunch:{...cloudLaunch,node:'9'.repeat(64)}},token:''});
    Object.assign(state.builds,{control:[{id:node_id,mode:'offline',recovering}],cloud_nodes:[c],nodes:[n]});
    page.location.origin='https://example.test';
    element('recovery-open').removeAttribute=()=>{};
    page.renderPool();assert.match(element('build-resources').innerHTML,recovering?/继续恢复/:/恢复设备/);
    await page.poolAction({dataset:{action:'pool-recover',id:node_id},setAttribute(){},removeAttribute(){}});
    page.checkCloudJoin();assert.equal(modal.open,true);assert.equal(element('cloud-pin-wrap').hidden,false);
    const cmd=element('recovery-command').textContent;
    const bash=element('cloud-command').textContent;
    for(const script of provider==='antigravity_remote'?[bash]:[bash,cmd]) {
      assert.ok(script.includes(cloudLaunch.node) && script.includes(attempt) && script.includes(node_id));
      assert.doesNotMatch(script,/guard-test|orch_node_|orch_cloud_/);
    }
    if(provider==='codex_cloud') {
      assert.match(cmd,/ORCH_CODEX_THREAD[\s\S]*codex exec --cloud resume/);
      assert.doesNotMatch(cmd,/codex cloud exec|--env|--last/);
      const uuid=crypto.randomUUID();
      page.setRecoveryLink('https://chatgpt.com/local/'+uuid);
      assert.ok(element('recovery-command').textContent.includes(`thread='${uuid}'`));
      page.setRecoveryLink('');
      assert.equal(element('recovery-command').textContent,cmd);
    }
    if(provider==='antigravity_remote') {
      assert.equal(cmd,"agy --remote-agent --project 'project-test'");
      assert.equal(element('pool-entry-antigravity_remote').href,'https://antigravity.google.com/remote?project=project-test');
      assert.match(element('recovery-method').textContent,/交互/);
      assert.match(element('cloud-network').textContent,/\/projects.*云端.*Bash/);
      assert.throws(()=>page.recoveryInstructions(provider,'outside-of-project','true'),/不支持/);
    }
    if(provider==='muse_vm') assert.match(cmd,/^仅在指定/);
    assert.throws(()=>page.recoveryInstructions(provider,"a';echo x",'true'),/环境/);
    assert.throws(()=>page.cloudLaunchCommand('x',node_id,cloudLaunch,false,"';echo x"),/标识/);
    element('cloud-pin').value='00112233';await page.submitEnrollment();
    assert.deepEqual(calls,[action,'confirm_recovery']);page.checkCloudJoin();assert.equal(modal.open,true);
    Object.assign(c,{joined:true,status:'ready'});n.online=true;page.checkCloudJoin();
    assert.equal(modal.open,false);assert.equal(element('recovery-command').textContent,'');
    assert.match(element('notice').textContent,/已恢复连接/);
  }
});

test('cloud pairing refuses non-TLS internet origins and cross-workspace path injection',()=>{
  const {page,state}=importFixture();
  Object.assign(page.location,{origin:'http://example.test',protocol:'http:'});
  assert.throws(()=>page.cloudEndpoint(),/HTTPS/);
  Object.assign(page.location,{origin:'https://example.test',protocol:'https:'});
  Object.assign(state,{mode:'naccount',account:{workspace:'../../admin'}});
  assert.throws(()=>page.cloudEndpoint(),/工作区/);
});

test('all three empty providers offer one-click import without creating fake units',async()=>{
  const posts=[];
  const {page,state,element,cloud_imports}=importFixture(async(path,opts)=>{
    const {provider,key}=JSON.parse(opts.body);
    assert.equal(path,'/v1/builds'); posts.push(JSON.parse(opts.body));
    const p=cloud_imports.find(c=>c.provider===provider && c.key===key);
    return Response.json({provider,environment:p.environment,created:true,id:'a'.repeat(32)});
  });
  page.renderPool();
  const table=element('build-resources').innerHTML;
  assert.equal(table.match(/data-action="pool-import"/g).length,3);
  assert.doesNotMatch(table,/Office <vm>/); assert.match(table,/Office &lt;vm&gt;/);
  assert.match(element('pool-states').innerHTML,/全部<span>0/);
  for(const {provider,key,name} of cloud_imports) {
    await page.poolAction({dataset:{action:'pool-import',id:provider,value:key},setAttribute(){},removeAttribute(){}});
    assert.deepEqual(posts.at(-1),{action:'import',provider,key});
    assert.equal(element('notice').textContent,`已导入 ${name} 配置，待连接探测。`);
  }
  state.pool.type='local'; page.renderPool();
  assert.doesNotMatch(element('build-resources').innerHTML,/pool-import/);
  state.pool.type='cloud'; state.pool.status='ready'; page.renderPool();
  assert.doesNotMatch(element('build-resources').innerHTML,/pool-import/);
});

test('modal binds preview to provider, ignores manual fields and locates the existing unit',async()=>{
  const posts=[],id='b'.repeat(32);
  const {page,state,element,modal,cloud_imports}=importFixture(async(_,opts)=>{
    posts.push(JSON.parse(opts.body));
    return Response.json({id,provider:'muse_vm',environment:'secure-vm',created:false});
  });
  page.poolAction({dataset:{action:'pool-add',id:'codex_cloud'}});
  assert.equal(element('pool-cloud-source').textContent,'Hub 配置');
  assert.equal(element('build-env').disabled,true);
  assert.equal(element('pool-submit').textContent,'一键导入');
  page.poolAction({dataset:{action:'pool-cloud-mode',value:'manual'}});
  assert.equal(element('build-env').disabled,false); element('build-env').value='other';
  element('build-provider').value='antigravity_remote'; page.syncEnrollmentProvider();
  assert.equal(element('pool-cloud-access').textContent,'仅探测');
  state.builds.resources.push({...cloud_imports[2],id});
  element('build-provider').value='muse_vm'; page.syncEnrollmentProvider();
  assert.equal(element('pool-cloud-env').textContent,'secure-vm');
  assert.equal(element('pool-submit').textContent,'查看已有单元');
  let focused=false;
  page.document.querySelectorAll=()=>[{dataset:{id:'cloud:'+id},focus(){focused=true;}}];
  await page.submitEnrollment();
  assert.equal(focused,true);
  assert.deepEqual(posts,[]);
  assert.equal(modal.open,false); assert.ok(state.pool.details.has('cloud:'+id));
  assert.equal(element('pool-cloud-env').textContent,'');
  state.builds.resources=[];
  page.poolAction({dataset:{action:'pool-add',id:'muse_vm'}});
  await page.submitEnrollment();
  assert.deepEqual(posts,[{action:'import',provider:'muse_vm',key:cloud_imports[2].key}]);
  assert.match(element('notice').textContent,/原配置未修改/);
});

test('stale catalog, mismatched import and stale session never report success',async()=>{
  let calls=0;
  const {page,state,element,modal,cloud_imports}=importFixture(async()=>{
    calls++; if(calls===2) state.rev++;
    return Response.json({id:'a'.repeat(32),created:true,provider:'muse_vm',environment:calls===1?'wrong':'secure-vm'});
  });
  page.poolAction({dataset:{action:'pool-add',id:'muse_vm'}});
  cloud_imports[2].key='e'.repeat(64);
  await page.submitEnrollment(); assert.equal(calls,0);
  assert.match(element('pool-enroll-error').textContent,/配置已更新/);
  page.syncEnrollmentProvider(); await page.submitEnrollment();
  assert.match(element('pool-enroll-error').textContent,/回执不匹配.*未确认是否写入/);
  await page.submitEnrollment(); assert.equal(calls,2);
  assert.equal(modal.open,true); assert.equal(element('notice').textContent,'');
});

test('manual cloud inventory escapes metadata and cannot enable before a fresh probe',async()=>{
  const {element,page}=setup(async path=>{
    if(path==='/v1/nodes')return Response.json([]);
    assert.equal(path,'/v1/builds');
    return Response.json({resources:[{id:'fixture',provider:'muse_vm',environment:'work',name:'<img onerror=alert(1)>',login:'https://muse.ai/',queued:0,authentication:'unverified'}],jobs:[]});
  });
  await page.refreshBuilds(()=>false); assert.equal(element('build-resources').innerHTML,undefined);
  await page.refreshBuilds(()=>true);
  const rows=element('build-resources').innerHTML;
  assert.match(rows,/人工交接/); assert.match(rows,/未验证/); assert.match(rows,/&lt;img/);
  assert.doesNotMatch(rows,/<img|data-value="enable"/);
});

test('pool keeps verified, enabled and schedulable separate across providers and devices',()=>{
  const {page}=setup();
  const cloud={connected:true,authentication:'operator_attested',provider:'codex_cloud',accepting_requests:true};
  assert.equal(page.cloudUnit(cloud).status,'ready');
  assert.equal(page.cloudUnit({...cloud,busy:true}).status,'busy');
  assert.equal(page.cloudUnit({...cloud,accepting_requests:false}).status,'off');
  assert.equal(page.cloudUnit({...cloud,authentication:'expired',connected:false}).status,'error');
  assert.equal(page.cloudUnit({...cloud,provider:'antigravity_remote',environment:'outside-of-project'}).status,'off');
  const n={online:true,workspaces:[{project_id:'orch'}],metrics:{active_tasks:0,max_concurrency:2,free_disk_gib:2}};
  assert.equal(page.localUnit(n).status,'ready');
  assert.equal(page.localUnit({...n,online:false}).status,'error');
  assert.equal(page.localUnit({...n,workspaces:[]}).status,'pending');
  assert.equal(page.localUnit({...n,metrics:{...n.metrics,active_tasks:2}}).status,'busy');
  assert.equal(page.localUnit({...n,metrics:{...n.metrics,free_disk_gib:0}}).status,'error');
});

test('pool groups units, filters by platform, preserves disclosure and scopes job history',async()=>{
  const n={node_id:'node',display_name:'<device>',os:'Windows',online:false,workspaces:[]};
  const r={id:'r',provider:'codex_cloud',name:'vm',environment:'demo',platform:{os:'Linux'},connected:true,authentication:'operator_attested'};
  const j={id:'j',provider:'codex_cloud',resource_id:'r',principal:'probe',state:'handoff'};
  const {page,state,element}=setup(async path=>Response.json(path==='/v1/nodes'?[n]:{resources:[r,{...r,id:'r2',name:'vm2'}],jobs:[j]}));
  await page.refreshBuilds(()=>true);
  const rows=()=>element('build-resources').innerHTML;
  assert.match(rows(),/2\/2 已验证/);assert.match(rows(),/自由设备/);assert.match(rows(),/&lt;device&gt;/);
  const jobs=element('build-jobs');
  assert.equal(jobs.hidden,true); assert.equal(jobs.innerHTML,'');
  Object.assign(state,{mode:'local-admin',token:'local'});
  jobs.scrollIntoView=()=>{};
  const toggle=()=>page.poolAction({isConnected:true,dataset:{action:'pool-history',id:'codex_cloud'}});
  toggle(); assert.equal(jobs.hidden,false); assert.match(jobs.innerHTML,/查看脚本并登记/);
  toggle(); assert.equal(jobs.hidden,true); assert.equal(jobs.innerHTML,'');
  state.pool.closed.add('codex_cloud');element('pool-search').value='linux';page.renderPool();
  assert.doesNotMatch(rows(),/自由设备/);assert.match(rows(),/data-id="codex_cloud" aria-expanded="false"/);
  assert.equal(jobs.hidden,true);
  state.pool.status='ready';page.renderPool();assert.match(rows(),/没有匹配/);
  page.resetPoolFilters();page.renderPool();assert.match(rows(),/自由设备/);
  assert.match(rows(),/为 自由设备 添加单元/);
  assert.match(rows(),/<span class="pool-mode">orch配对<\/span>/);
});

function openDeviceModal({page,element,document},type) {
  const modal=element('pool-enroll');
  modal.showModal=()=>{modal.open=true;}; modal.close=()=>{modal.open=false;};
  element('build-provider').focus=()=>{};
  element('build-add').reset=()=>{};
  document.querySelectorAll=()=>[];
  page.poolAction({isConnected:true,dataset:{action:'pool-type',value:type}});
  page.poolAction({dataset:{action:'pool-add'}});
  assert.equal(element('build-provider').value,type);
  assert.equal(element('pool-cloud-fields').hidden,true);
  assert.equal(element('build-env').disabled,true);
  assert.equal(element('build-name').disabled,true);
}

test('empty free-device provider pairs only on request and clears the code on switching or closing',async()=>{
  let requests=0;
  const fixture=setup(async(path,opts)=>{
    requests++; assert.equal(path,'/v1/pairing/codes'); assert.equal(opts.method,'POST');
    return Response.json({pairing_code:'orch_pair_'+'a'.repeat(24),expires_at_ms:Date.now()+60000});
  });
  const {state,page,element}=fixture;
  Object.assign(state,{mode:'local-admin',token:'local',builds:{resources:[],nodes:[],jobs:[],looms:null}});
  page.refreshAll=async()=>{}; page.renderPool();
  assert.match(element('build-resources').innerHTML,/自由设备[\s\S]*0\/0 在线[\s\S]*为 自由设备 添加单元/);
  openDeviceModal(fixture,'local');
  assert.equal(requests,0); assert.equal(element('pool-submit').textContent,'生成配对码');
  await page.submitEnrollment();
  assert.equal(element('pool-pair-output').hidden,false); assert.equal(element('pool-submit').textContent,'完成');
  element('build-provider').value='loom';page.syncEnrollmentProvider();
  assert.equal(element('pool-pair-secret').textContent,''); assert.equal(element('pool-submit').disabled,true);
  await page.submitEnrollment(); assert.equal(requests,1);
  element('build-provider').value='local';page.syncEnrollmentProvider();
  await page.submitEnrollment(); await page.submitEnrollment();
  assert.equal(requests,2); assert.equal(element('pool-pair-secret').textContent,'');
  assert.equal(element('pool-enroll').open,false);
});

test('SSH enrollment never submits a pairing code, hides secrets and checks the receipt',async()=>{
  const id='orch-ssh-'+'b'.repeat(32), target={id,endpoint:'build@host:22',project:'demo',directory:'/srv/demo'};
  let attempts=0;
  const fixture=setup(async(path,opts)=>{
    assert.equal(path,'/v1/pairing/ssh'); assert.equal(opts.method,'POST');
    assert.deepEqual(JSON.parse(opts.body),{id,name:'build'});
    return Response.json({node_id:++attempts===1?'wrong':id});
  });
  const {state,page,element}=fixture;
  Object.assign(state,{mode:'local-admin',token:'local',builds:{resources:[],nodes:[],jobs:[],ssh_targets:[]}});
  page.refreshAll=async()=>{};
  openDeviceModal(fixture,'local');
  element('pool-pair-secret').textContent='secret';
  page.syncEnrollmentProvider('ssh');
  assert.equal(element('pool-pair-secret').textContent,'');assert.equal(element('pool-orch-fields').hidden,true);
  assert.equal(element('pool-submit').disabled,true);await page.submitEnrollment();assert.equal(attempts,0);
  state.builds.ssh_targets=[target];page.syncEnrollmentProvider('ssh');
  assert.equal(element('pool-submit').disabled,false);assert.match(element('pool-ssh-hint').textContent,/\/srv\/demo/);
  element('pool-ssh-name').value='build';await page.submitEnrollment();
  assert.match(element('pool-enroll-error').textContent,/回执不匹配/);assert.equal(element('pool-enroll').open,true);
  await page.submitEnrollment();assert.equal(element('pool-enroll').open,false);assert.equal(state.pool.type,'local');
  state.builds.nodes=[{node_id:id,display_name:'build',online:true,workspaces:[{project_id:'demo'}],metrics:{max_concurrency:1,active_tasks:0}}];
  page.renderPool(); assert.match(element('build-resources').innerHTML,/ssh配对[\s\S]*data-action="pool-compose"/);
  page.syncEnrollmentProvider('ssh');assert.equal(element('pool-submit').disabled,true);
});

test('Loom filter opens the account cluster without a cloud environment form or local account request',async()=>{
  const calls=[];
  const {page,state,element}=setup(async path=>{
    calls.push(path);return Response.json(path==='/v1/nodes'?[]:{resources:[],jobs:[]});
  });
  Object.assign(state,{mode:'local-admin',token:'local'});
  await page.refreshBuilds(()=>true);
  assert.match(element('pool-types').innerHTML,/data-action="pool-type" data-value="loom"/);
  element('pool-enroll').open=false;
  page.poolAction({isConnected:true,dataset:{action:'pool-type',value:'loom'}});
  assert.equal(element('pool-enroll').open,false);
  assert.match(element('build-resources').innerHTML,/NAccount 工作区/);
  assert.deepEqual(calls,['/v1/builds','/v1/nodes']);
});

const loomHost={hostId:'pc',name:'<PC>',kind:'desktop',isLocal:false,online:true,enabled:true,
  apps:[{displayName:'<Otter>'}],connections:[]};
const loomCatalog=loomId=>({protocol:'loom.domain_catalog.v1',loomId,enrollmentGeneration:4,bindingVersion:2,
  catalogState:'valid',catalogRevision:3,hosts:[{...loomHost,isLocal:true,hostId:'main',name:'主机快照'},loomHost]});
function clusterFixture(read,nodes=[],ids=['loom-a']) {
  const fixture=setup(async(path,opts)=>{
    assert.equal(opts.method,'GET');assert.equal(opts.headers['X-Orch-Session'],'session');
    if(path==='/v1/nodes') return Response.json(nodes);
    if(path==='/v1/builds') return Response.json({resources:[],jobs:[]});
    if(path==='/v1/looms') return Response.json({looms:ids.map(loomId=>({loomId,label:'<'+loomId+'>',bindingVersion:2,enrollmentGeneration:4}))});
    return read(path.split('/')[3]);
  });
  Object.assign(fixture.state,{mode:'naccount',account:{workspace:'A',guard:'session'}});
  return fixture;
}
test('Loom enrollment syncs the selected account device without a build or a pairing write',async()=>{
  let catalog=loomCatalog('loom-a');
  const fixture=clusterFixture(()=>Response.json(catalog));
  const {page,state,element}=fixture;
  await page.refreshBuilds(()=>true);
  openDeviceModal(fixture,'loom');
  assert.match(element('pool-loom-device').innerHTML,/&lt;PC&gt;.*待验证/);
  assert.equal(element('pool-submit').textContent,'同步设备');
  element('pool-loom-device').value='loom:loom-a:pc';
  catalog={...catalog,hosts:catalog.hosts.slice(0,1)};
  await page.submitEnrollment();
  assert.equal(element('pool-enroll').open,true);assert.match(element('pool-enroll-error').textContent,/重新选择/);
  assert.doesNotMatch(element('build-resources').innerHTML,/loom:loom-a:pc/);
  element('pool-loom-device').value='loom:loom-a:main';
  await page.submitEnrollment();
  assert.equal(state.pool.details.has('loom:loom-a:main'),true);
  assert.equal(element('pool-enroll').open,false);assert.equal(state.busy,false);
  assert.equal(element('pool-loom-device').innerHTML,'');
});

test('same-account clusters count installations once and never route an unverified child as a node',async()=>{
  const node={node_id:'loom-a',display_name:'完整主机',online:true,workspaces:[{project_id:'p'}],metrics:{active_tasks:0,max_concurrency:1}};
  const {page,state,element}=clusterFixture(id=>Response.json(loomCatalog(id)),[node,{...node,node_id:'pc'}],['loom-a','loom-b']);
  await page.refreshBuilds(()=>true);
  assert.match(element('build-resources').innerHTML,/自由设备/);
  state.pool.type='loom';page.renderPool();
  const rows=()=>element('build-resources').innerHTML;
  assert.match(rows(),/4 台 · 1 在线/);assert.match(rows(),/1\/4 可用/);
  assert.match(rows(),/loom:loom-b:main/);assert.doesNotMatch(rows(),/loom:loom-a:main|自由设备/);
  assert.match(rows(),/loom:loom-a:pc/);assert.match(rows(),/loom:loom-b:pc/);
  assert.match(rows(),/快照时在线/);assert.match(rows(),/&lt;Otter&gt;/);assert.doesNotMatch(rows(),/<PC>|<Otter>|<loom-a>/);
  assert.equal(state.nodes.length,0);assert.match(element('pool-states').innerHTML,/只读<span>1/);
  assert.match(element('pool-states').innerHTML,/待验证<span>2/);
  state.pool.status='pending';page.renderPool();assert.doesNotMatch(rows(),/#compose|data-action="build"|只读/);
  element('pool-search').value='loom-b';page.renderPool();assert.doesNotMatch(rows(),/loom:loom-a/);
  element('pool-search').value='';state.pool.status='all';page.renderPool();
  assert.match(rows(),/4 台 · 1 在线/);
  assert.equal(rows().match(/同账号设备集群/g)?.length,1);
  assert.doesNotMatch(rows(),/查看设备|我的 Loom|pool-cluster/);
  assert.equal(element('build-jobs').hidden,true);
});

test('all state tabs stay in order, with zero counts and selection intact across types and empty searches',async()=>{
  const {page,element,state}=clusterFixture(id=>Response.json(loomCatalog(id)));
  await page.refreshBuilds(()=>true);
  const click=(action,value)=>page.poolAction({isConnected:true,dataset:{action,value}});
  click('pool-status','pending');
  for(const type of ['cloud','loom','local','all','loom']) {
    click('pool-type',type);
    for(const query of ['','no-match']) {
      element('pool-search').value=query; page.renderPool();
      const html=element('pool-states').innerHTML;
      assert.deepEqual([...html.matchAll(/data-value="(.*?)"/g)].map(m=>m[1]),['all','ready','busy','pending','readonly','error','off']);
      assert.equal(state.pool.status,'pending');assert.match(html,/data-value="pending" aria-pressed="true"/);
      assert.equal((html.match(/<span>0<\/span>/g)||[]).length,!query&&['loom','all'].includes(type)?4:7);
    }
  }
});

test('Loom handoff joins only the exact authorized child, counts it once, and never uses the parent',async()=>{
  const {page,element,state}=clusterFixture(id=>Response.json(loomCatalog(id)),[],['loom-a','loom-b']);
  await page.refreshBuilds(()=>true);
  const target={loom_id:'loom-a',host_id:'pc',binding_version:2,enrollment_generation:4,catalog_revision:3,
    expires_at:Date.now()+10000,available:true,id:'loom-scoped',epoch:'generation'};
  state.builds.loom_targets=[target];
  const r={provider:'loom',id:target.id,connected:true,accepting_requests:true,enabled:true};
  state.builds.resources=[r];state.pool.status='ready';page.renderPool();
  const rows=()=>element('build-resources').innerHTML;
  assert.match(rows(),/1\/1 可用/);assert.match(rows(),/loom:loom-a:pc/);
  assert.match(rows(),/人工交接/);assert.doesNotMatch(rows(),/只读|loom:loom-b|#compose|pool-compose/);
  assert.match(element('pool-states').innerHTML,/全部<span>4/);
  assert.match(rows(),/data-id="loom-scoped" data-value="probe_loom"/);
  const calls=[];page.confirmAction=async()=>({});
  page.fetch=async(path,init)=>{assert.equal(path,'/v1/builds');calls.push(JSON.parse(init.body));return Response.json({id:'job',provider:'loom',resource_id:target.id});};
  page.inspectBuild=async id=>assert.equal(id,'job');element('build-inspector').scrollIntoView=()=>{};
  await page.buildAction(target.id,'probe_loom');
  assert.deepEqual(calls,[{action:'probe_loom',id:target.id,epoch:'generation'}]);
  for(const delta of [{available:false},{expires_at:1},{catalog_revision:4},{enrollment_generation:5},{binding_version:3}]) {
    state.builds.loom_targets=[{...target,...delta}];page.renderPool();assert.doesNotMatch(rows(),/loom:loom-a:pc/);
    await assert.rejects(page.buildAction(target.id,'probe_loom'),e=>e.local);
  }
  assert.equal(calls.length,1);
  for(const [host,status] of [[{enabled:false},'off'],[{online:false},'error'],[{online:null},'pending']])
    assert.equal(page.loomChild({...loomHost,...host},target,r).status,status);
  assert.equal(page.loomChild(loomHost,target,{...r,busy:true}).status,'busy');
});

test('invalid, revoked and failed Loom reads clear stale devices and do not suppress other providers',async()=>{
  let result=Response.json(loomCatalog('loom-a'));
  const {page,state,element}=clusterFixture(()=>result,[{node_id:'other',display_name:'其他设备'}]);
  const refresh=()=>page.refreshBuilds(()=>true);
  await refresh();assert.match(element('build-resources').innerHTML,/loom:loom-a:pc/);
  for(const delta of [{loomId:'loom-z'},{enrollmentGeneration:5},{catalogState:'unavailable'},
    {catalogAccess:{state:'withdrawn',expiresAt:Date.now()+20000}},{catalogAccess:{state:'allowed',expiresAt:1}}]) {
    result=Response.json({...loomCatalog('loom-a'),...delta});await refresh();
    assert.doesNotMatch(element('build-resources').innerHTML,/loom:loom-a:pc/);
  }
  result=new Response(null,{status:503});await refresh();
  assert.match(element('build-resources').innerHTML,/读取失败/);assert.match(element('build-resources').innerHTML,/其他设备/);
  result=new Response(null,{status:403});await assert.rejects(refresh(),e=>e.status===403);
  const old=state.builds;result=Response.json(loomCatalog('loom-a'));
  const pending=refresh();state.account={workspace:'B',guard:'session'};await pending;assert.equal(state.builds,old);
});

test('a changed identity cannot confirm remote execution or import an earlier receipt',async()=>{
  const {page,state,element}=setup(()=>assert.fail('unexpected request'));
  state.buildJob={id:'abc',remote_id:'ref'};
  element('build-remote').value='ref';page.confirmAction=async()=>{state.rev++;return {};};
  await page.registerBuild();
  element('build-file').files=[{size:120,text:async()=>{state.rev++;return JSON.stringify({manifest:{spec:{id:'abc'}}});}}];
  await assert.rejects(page.finishBuild(),e=>e.local);
  element('build-file').files=[{size:1600001}]; await assert.rejects(page.finishBuild(),e=>e.local);
});

test('provider links are fixed before enrollment; active jobs resume instead of probing again',()=>{
  const html=readFileSync(new URL('../dist/index.html',import.meta.url),'utf8').split('<script id="console-app">')[0];
  for(const url of ['https://chatgpt.com/codex/settings/environments','https://antigravity.google.com/remote','https://muse.ai/'])
    assert.ok(html.includes(`href="${url}" target="_blank" rel="noopener noreferrer"`));
  const {page}=setup();
  const row=page.buildRow({id:'x',provider:'muse_vm',login:'javascript:bad()',current_job:'job'});
  assert.match(row,/data-id="job" data-value="inspect"/);
  assert.doesNotMatch(row,/javascript:|data-value="probe"|data-value="configure"/);
});

test('standalone cloud does not suggest an invalid project id and only probes show the export path',async()=>{
  const resource={id:'a',provider:'antigravity_remote',environment:'outside-of-project'};
  const job={id:'job',resource_id:'a',provider:resource.provider,state:'running',principal:'probe',logs:[]};
  const {page,state,element}=setup(async()=>Response.json(job));
  state.builds={resources:[resource]};
  element('build-running').reset=element('build-finish').reset=()=>{};
  assert.match(page.buildRow(resource),/No Project · Cloud Conversation · Request Review/);
  assert.match(page.buildRow(resource),/仅限探测/);
  assert.doesNotMatch(page.buildRow({...resource,connected:true,policy:{}}),/--project|data-value="configure"|data-value="enable"/);
  assert.match(page.buildRow({...resource,environment:'isolated'}),/--project isolated/);
  await page.inspectBuild(job.id,()=>true);
  assert.ok(element('build-details').innerHTML.includes('orch-probe-job/receipt.json'));
  job.principal='owner';await page.inspectBuild(job.id,()=>true);
  assert.doesNotMatch(element('build-details').innerHTML,/receipt.json/);
});

function client(char,scopes=['builds_use']) {
  return {label:'<worker>',token_id:'mcp_'+char.repeat(32),scopes,expires_at_ms:Date.now()+60000};
}
test('script copy rechecks handoff and cannot reuse a withdrawn script',async()=>{
  const old={id:'job',project:'orch-probe',state:'handoff',script:'echo approved',logs:[]};
  let fresh={...old,script:undefined},copies=[];
  const {page,state}=setup(async(path,init)=>{
    assert.deepEqual(JSON.parse(init.body),{action:'inspect',id:'job'});return Response.json(fresh);
  });
  page.navigator={clipboard:{writeText:s=>copies.push(s)}};page.confirmAction=async()=>({});
  state.builds={resources:[]};state.buildJob=old;
  await assert.rejects(page.buildAction('job','copy'),/未复制/);assert.deepEqual(copies,[]);
  fresh=old;state.buildJob=old;await page.buildAction('job','copy');assert.deepEqual(copies,[old.script]);
});
test('only eligible clients appear; restoring policy cannot retain a selection from another resource',async()=>{
  const a=client('a'),b=client('b',['tasks_read']),c={...client('c'),expires_at_ms:1};
  const {state,page,element}=setup(async path=>{assert.equal(path,'/v1/mcp/tokens');return Response.json([a,b,c]);});
  state.builds={resources:[{id:'one',policy:{clients:[a.token_id,c.token_id]}},{id:'two'}]};
  element('bp-project').focus=()=>{};
  await page.buildAction('one','configure');
  const rows=element('bp-clients').innerHTML;
  assert.match(rows,/&lt;worker&gt;/);assert.match(rows,/ checked/);assert.match(rows,/移除失效授权/);
  assert.ok(!rows.includes(b.token_id));assert.equal(rows.match(/type="checkbox"/g).length,1);
  await page.buildAction('two','configure');
  assert.doesNotMatch(element('bp-clients').innerHTML,/ checked|失效授权/);
});

test('confirmed client list is rechecked before mutation; revocation and identity change stop a save',async()=>{
  const a=client('a');let live=[a],sent=[];
  const {state,page,element,document}=setup(async (path,init)=>{
    if(path==='/v1/mcp/tokens') return Response.json(live);
    sent.push(JSON.parse(init.body));return Response.json({id:'one'});
  });
  state.builds={resources:[{id:'one',environment:'my-env'}]};element('bp-project').focus=()=>{};
  await page.buildAction('one','configure');
  document.querySelectorAll=()=>[{value:a.token_id}];
  page.confirmAction=async(_,prompt)=>{assert.ok(prompt.includes(a.token_id)&&prompt.includes('my-env'));live=[];return {};};
  await assert.rejects(page.saveBuildPolicy(),/授权已变化/);assert.equal(sent.length,0);
  live=[a];page.confirmAction=async()=>{state.rev++;return {};};
  await page.saveBuildPolicy();assert.equal(sent.length,0);
  page.confirmAction=async()=>({});await page.saveBuildPolicy();
  assert.deepEqual(sent[0].policy.clients,[a.token_id]);assert.equal(sent[0].policy.max_cost_cents,0);
  assert.equal(element('bp-clients').innerHTML,'');
});

function probe() {
  const spec={id:'job',resource_id:'resource',project:'probe',commit:'a'.repeat(64),provider:'muse_vm',target:'x86_64-unknown-linux-gnu',profile:'release',timeout_secs:300};
  const job={...spec,state:'running',principal:'probe',remote_id:'remote'};
  // Only the signatures used in the browser preflight; not a valid Hub ZIP.
  const zip=Buffer.alloc(182);zip.write('PK\x03\x04');zip.write('result.bin\x7fELF',30);
  const sha256=createHash('sha256').update(zip).digest('hex'),toolchain='1.90.0';
  const receipt={manifest:{spec,exit_code:0,elapsed_ms:27,filename:'build.zip',size:zip.length,sha256,toolchain},
    platform:{os:'Linux',arch:'x86_64',cpu:2,memory_mib:null,disk_mib:1200,toolchain},
    lines:['source ok','build ok','test ok'],zip_base64:zip.toString('base64')};
  return {job,receipt};
}
test('receipt preflight rejects unexpected fields, console data, wrong versions and hashes before upload',async()=>{
  const {page,state,element}=setup(()=>assert.fail('unexpected request'));
  page.confirmAction=()=>assert.fail('should never reach confirmation');
  for(const mutate of [r=>r.extra='private',r=>r.manifest.spec.token='private',r=>r.lines.push('private log'),
    r=>r.manifest.spec.commit='b'.repeat(64),r=>r.manifest.spec.timeout_secs=301,r=>r.lines.pop(),
    r=>r.manifest.sha256='0'.repeat(64),r=>r.manifest.exit_code=1,r=>r.platform.cpu='unexpected']) {
    const {job,receipt}=probe();state.buildJob=job;mutate(receipt);
    element('build-file').files=[{size:900,text:async()=>JSON.stringify(receipt)}];
    await assert.rejects(page.finishBuild(),e=>e.local);
  }
});
test('browser accepts runner success and failure shapes and checks the download digest',async()=>{
  const {job,receipt}=probe();const {page}=setup(async()=>Response.json(receipt));
  await page.checkBuildReceipt(receipt,job,300);
  receipt.manifest.sha256='0'.repeat(64);
  await assert.rejects(page.downloadBuild('job','artifact',()=>true),/产物校验失败/);
  Object.assign(receipt.manifest,{exit_code:101,size:0,sha256:''});
  receipt.zip_base64='';receipt.lines=['source ok','build failed','rustc E0308'];
  await page.checkBuildReceipt(receipt,job,300);
});

test('preview text must match its exact cloud digest and is rechecked after confirmation',async()=>{
  const {job,receipt}=probe(),sent=[];
  Object.assign(receipt.manifest,{exit_code:1,size:0,sha256:'',toolchain:'unknown'});
  receipt.platform.toolchain='unknown';receipt.zip_base64='';
  receipt.lines=['rustc lookup failed','cargo lookup failed','toolchain failed'];
  const {page,state,element}=setup(async(path,init)=>{
    const body=JSON.parse(init.body);sent.push(body);return Response.json({...job,state:'failed',logs:receipt.lines});
  });
  state.buildJob=job;state.builds={resources:[]};
  const raw=element('build-raw'),digest=element('build-digest'),file=element('build-file');
  file.files=[];raw.value=JSON.stringify(receipt);element('build-finish').reset=()=>{};
  page.confirmAction=()=>assert.fail('invalid input must stay local');
  await assert.rejects(page.finishBuild(),/SHA-256/);
  digest.value=createHash('sha256').update(raw.value).digest('hex');
  raw.value+=' ';await assert.rejects(page.finishBuild(),/SHA-256/);raw.value=raw.value.trim();
  file.files=[{}];await assert.rejects(page.finishBuild(),/同时使用/);file.files=[];
  page.confirmAction=async()=>{raw.value+=' ';return true;};
  await page.finishBuild();assert.equal(sent.length,0);raw.value=raw.value.trim();
  page.confirmAction=async()=>true;await page.finishBuild();
  assert.deepEqual(sent.map(s=>s.action),['finish','inspect']);assert.deepEqual(sent[0].receipt,receipt);
  receipt.lines=['/private/rustc lookup failed'];await assert.rejects(page.checkBuildReceipt(receipt,job,300),/日志无效/);
  const success=probe();success.receipt.lines.push('rustc lookup failed');
  await assert.rejects(page.checkBuildReceipt(success.receipt,success.job,300),/缺少匹配/);
});
