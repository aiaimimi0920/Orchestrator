import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {boot} from './page.mjs';

const original={account_id:'before',provider:'cloudflare',credential_revision:'a'.repeat(64)};
const newer={...original,credential_revision:'b'.repeat(64)};

test('malformed or overprivileged client inventory hides the visible credential and blocks issuing',async()=>{
  const client={label:'reader',token_id:'mcp_'+'1'.repeat(32),expires_at_ms:Date.now()+60000,scopes:['tasks_read']};
  for(const corrupt of [{private:'extra'},{label:'orch_mcp_mistake'},{scopes:['unknown']},{scopes:['tasks_read','tasks_read']}]) {
    const {page,state,element}=resources(async()=>Response.json([{...client,...corrupt}]));
    Object.assign(state,{tab:'mcp',page:'resources',clients:[client],visibleClient:client.token_id});
    element('mcp-secret').textContent='previous';
    await assert.rejects(page.refreshResources(()=>true),/授权清单/);
    assert.equal(state.clients,null);
    assert.equal(element('mcp-secret').textContent,'');
  }
});

test('a different or malformed revoke receipt cannot clear a visible client or claim success',async()=>{
  const client={label:'review',token_id:'mcp_'+'1'.repeat(32),expires_at_ms:Date.now()+60000,scopes:['tasks_read']};
  for(const reply of [{token_id:'other',revoked:true},{token_id:client.token_id,revoked:'yes'}]) {
    const {page,state,element}=resources(async(url,init)=>{
      assert.equal(url,'/v1/mcp/tokens/'+client.token_id);assert.equal(init.method,'DELETE');
      return Response.json(reply);
    });
    state.clients=[client];state.visibleClient=client.token_id;
    element('mcp-secret').textContent='same';
    await assert.rejects(page.revokeClient(client.token_id),/回执/);
    assert.equal(element('mcp-secret').textContent,'same');
    assert.equal(state.visibleClient,client.token_id);
  }
});

test('an old Hub or a stale confirmation cannot issue or revoke authority',async()=>{
  const {page,state,element}=resources(async()=>assert.fail('unexpected request'));
  element('mcp-label').value='reader';
  await assert.rejects(page.issue('mcp'),e=>e.local);
  const client={label:'review',token_id:'mcp_'+'1'.repeat(32),expires_at_ms:Date.now()+60000,scopes:['tasks_read']};
  state.clients=[client];
  page.confirmAction=async()=>{state.rev++;return {};};
  await page.revokeClient(client.token_id);
});

function resources(fetch) {
  const setup=boot({fetch});
  const {page,element,document}=setup;
  page.window={addEventListener(){}};
  for(const name of ['resources','identity'])
    vm.runInContext(readFileSync(new URL('../src/'+name+'.js',import.meta.url),'utf8'),page);
  const state=vm.runInContext('state',page);
  state.mode='naccount'; state.account={guard:'old',workspace:'old'};
  document.querySelectorAll=()=>[{value:'tasks_read'}];
  page.confirmAction=async()=>({});
  element('acc-id').value='before';
  element('acc-provider').value='cloudflare';
  element('acc-secret').value='private-a';
  element('account-form').reset=()=>{throw Error('unexpected draft reset');};
  return {...setup,state};
}

test('an edit during the account preflight or replacement dialog cannot mix credentials and providers',async()=>{
  for(const stage of ['list','confirm']) {
    const {element,page,state}=resources(async(url,init)=>{
      assert.equal(init.method,'GET');
      if(stage==='list') element('acc-provider').value='google';
      return Response.json([original]);
    });
    state.accounts=[original];
    page.confirmAction=async()=>{element('acc-secret').value='private-b';return {};};
    await assert.rejects(page.accountSave(),e=>e.local && e.message.includes('未提交'));
  }
});

test('a late account receipt preserves the next draft, without retaining the old credential',async()=>{
  for(const rotate of [true,false]) {
    const {element,page}=resources(async(url,init)=>{
      if(init.method==='GET') return Response.json([]);
      const {operation,account:{account_id,provider,secret_payload}}=JSON.parse(init.body);
      assert.equal(operation,'create');
      assert.equal(url,'/v1/account-changes');
      assert.equal(secret_payload,'private-a');
      element('acc-id').value='after';
      if(rotate) element('acc-secret').value='private-b';
      return Response.json({operation,account_id,provider,credential_revision:newer.credential_revision});
    });
    await page.accountSave();
    assert.equal(element('acc-id').value,'after');
    assert.equal(element('acc-secret').value,rotate?'private-b':'');
    assert.match(element('notice').textContent,/已保留/);
  }
});

test('wrong account or removal receipts never appear successful',async()=>{
  const {page,state}=resources(async(url,init)=>Response.json(init.method==='GET'?[]:{account_id:'other',removed:true}));
  await assert.rejects(page.accountSave(),/回执/);
  state.accounts=[original];
  for(const action of ['remove-node','remove-account','cooldown'])
    await assert.rejects(page.resourceAction(action,'before'),/回执/);
});

test('an unseen, missing, malformed or cross-provider generation cannot authorize an edit',async()=>{
  for(const rows of [[],[newer],[{...original,credential_revision:null}],[original,original],[{...original,provider:'google'}]]) {
    const {page,state}=resources(async(url,init)=>{
      assert.equal(init.method,'GET');
      return Response.json(rows);
    });
    state.accounts=[original];
    await assert.rejects(page.accountSave(),e=>e.local);
  }
});

test('stale create, rotation, deletion and cooldown preserve the draft and never retry unconditionally',async()=>{
  for(const operation of ['create','rotate','remove','cooldown']) {
    let writes=0;
    const {page,state,element}=resources(async(url,init)=>{
      if(init.method==='GET') return Response.json(state.accounts);
      assert.equal(url,'/v1/account-changes');
      const body=JSON.parse(init.body);
      assert.equal(body.operation,operation);
      if(operation!=='create') assert.equal(body.expected_revision,original.credential_revision);
      if(operation==='rotate') assert.deepEqual(Object.keys(body).sort(),
        ['account_id','expected_revision','operation','provider','secret_payload']);
      writes++;
      return new Response('conflict',{status:409});
    });
    if(operation!=='create') state.accounts=[original];
    page.confirmAction=async()=>{state.accounts=[newer];return {};};
    const pending=['create','rotate'].includes(operation)?page.accountSave():
      page.resourceAction(operation==='remove'?'remove-account':operation,'before');
    await assert.rejects(pending,e=>e.local && e.message.includes('未写入'));
    assert.equal(writes,1);
    assert.equal(element('acc-secret').value,'private-a');
  }
});

test('an unchanged generation or an old Hub cannot acknowledge a rotation',async()=>{
  for(const status of [200,405]) {
    const {page,state}=resources(async(url,init)=>init.method==='GET'?Response.json([original]):
      Response.json({...original,operation:'rotate'},{status}));
    state.accounts=[original];
    await assert.rejects(page.accountSave(),status===200?/回执/:/升级/);
  }
});

test('a malformed pair code or expanded token scope hides both old and new credentials',async()=>{
  const {element,page,state}=resources(async()=>Response.json({pairing_code:'wrong',label:'reader',token_id:'mcp_'+'1'.repeat(32),mcp_token:'orch_mcp_client2_a.b',
    scopes:['tasks_read','tasks_write'],expires_at_ms:Date.now()+60000}));
  state.clients=[];
  element('mcp-label').value='reader';
  for(const kind of ['pair','mcp']) {
    element(kind+'-secret').textContent='previous';
    await assert.rejects(page.issue(kind),/回执/);
    assert.equal(element(kind+'-secret').textContent,'');
    assert.equal(element(kind+'-output').hidden,true);
  }
});

test('late logout must not clear the newly selected identity or report false success',async()=>{
  for(const success of [false,true]) {
    const {page,state,element}=resources(async()=>{
      if(success) {state.auth++;state.account={guard:'new'};}
      return Response.json({signedOut:success});
    });
    await page.signOut();
    assert.equal(state.account.guard,success?'new':'old');
    assert.equal(element('notice').textContent,'');
    if(!success) assert.match(element('sync-error').textContent,/未确认退出/);
  }
});

test('an expired session while loading a Loom catalog propagates to session reset',async()=>{
  const {page}=resources(async path=>path==='/v1/looms'?Response.json({looms:[{loomId:'a'}]}):
    new Response('denied',{status:403}));
  await assert.rejects(page.refreshLooms(()=>true),err=>err.status===403);
});

test('node telemetry renders live CPU, RAM, disk capacity badges and quarantine guidance safely',async()=>{
  const fleet=[
    {node_id:'n-ok',display_name:'Workstation <A>',os:'windows',online:true,tags:['rust'],workspaces:[{project_id:'Orch'}],
      lan:{local_ips:['192.168.1.10']},metrics:{active_tasks:1,max_concurrency:4,cpu_usage_pct:23.6,free_mem_mib:16384,free_disk_gib:120}},
    {node_id:'n-warn',display_name:'Laptop',os:'linux',online:true,tags:[],workspaces:[],
      lan:{local_ips:[]},metrics:{active_tasks:0,max_concurrency:2,cpu_usage_pct:70.2,free_mem_mib:512,free_disk_gib:3}},
    {node_id:'n-crit',display_name:'Mini',os:'macos',online:false,tags:[],workspaces:[],
      lan:{local_ips:[]},metrics:{active_tasks:0,max_concurrency:2,cpu_usage_pct:5,free_mem_mib:2048,free_disk_gib:0}},
  ];
  const {page,state,element}=resources(async path=>Response.json(path==='/v1/nodes'?fleet:{looms:[]}));
  Object.assign(state,{page:'resources',tab:'nodes'});
  await page.refreshResources(()=>true);
  const markup=element('nodes-list').innerHTML;
  assert.match(markup,/Workstation &lt;A&gt;/);
  assert.match(markup,/CPU 24% · 可用内存 16\.0 GiB · 可用磁盘 120 GiB/);
  assert.match(markup,/CPU 70% · 可用内存 512 MiB · 可用磁盘 3 GiB/);
  assert.match(markup,/pill signal">磁盘偏低 \(3 GiB\)/);
  assert.match(markup,/pill danger">磁盘不足 \(0 GiB · 暂停工作区派发\)/);
  assert.match(markup,/--quarantine-scratch/);

  Object.assign(state,{page:'compose'});
  await page.refreshResources(()=>true);
  assert.match(element('task-pinned-node').innerHTML,/Mini · 离线 · 磁盘不足/);
});
