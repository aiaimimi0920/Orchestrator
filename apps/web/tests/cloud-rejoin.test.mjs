import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,importFixture} from './builds-fixture.mjs';

const workspace='a'.repeat(64),guard='b'.repeat(43);
const current={bootstrap:'c'.repeat(64),node:'d'.repeat(64)};
const stale={bootstrap:'e'.repeat(64),node:'f'.repeat(64)};
const id=`orch-cloud-muse_vm-${'1'.repeat(32)}-secure-vm`;

const remote='https://antigravity.google.com/remote',provider='antigravity_remote';
for(const suffix of ['/','/12345678-1234-4321-8901-123456789abc']) test(`Remote link ${suffix} enrolls only its project ID and clears the return target`,async()=>{
  const environment='abcd1234-1234-4567-89ab-123456789abc',calls=[];
  const {page,state,element,cloud_imports}=importFixture(async(path,options)=>{
    calls.push([path,JSON.parse(options.body)]);
    return Response.json({node_id:`orch-cloud-${provider}-${'d'.repeat(32)}-${environment}`,assets:current,expires_at_ms:Date.now()+600000});
  });
  Object.assign(page,{setTimeout:()=>1,clearTimeout:()=>{}}); page.location.origin='https://example.test';
  Object.assign(state,{mode:'naccount',account:{workspace,guard,cloudLaunch:current},token:''});
  state.builds.cloud_nodes=[];
  await page.poolAction({dataset:{action:'pool-connect',id:provider}});
  element('pool-project').value=`${remote}${suffix}?project=${environment}`;
  await page.submitEnrollment();
  assert.deepEqual(calls,[['/v1/cloud-joins',{action:'start',provider,key:cloud_imports[1].key,environment}]]);
  assert.equal(element('pool-cloud-env').textContent,environment);
  assert.equal(element('pool-entry-antigravity_remote').href,`${remote}${suffix==='/'?'':suffix}?project=${environment}`);
  if(suffix!=='/') assert.equal(element('pool-entry-antigravity_remote').textContent,'返回云会话 ↗');
  assert.ok(element('cloud-command').textContent.includes(environment));
  assert.ok(!element('cloud-command').textContent.includes(remote));
  state.cloudJoining.approved=true;
  page.closeEnrollment();
  assert.equal(element('pool-entry-antigravity_remote').href,remote);
  assert.equal(element('pool-entry-antigravity_remote').textContent,'Antigravity 项目 ↗');
  assert.doesNotMatch(element('pool-project').value,/https:/);
});

test('Remote link parsing cannot replace a configured or recovering project or accept a local control link',()=>{
  const {page,element,cloud_imports}=importFixture();
  const entry=element('pool-project'),p=cloud_imports[1],url=remote+'?project=abc';
  for(entry.value of [remote,url+'&token=x',url+'#x',url+'&project=y',url+'/..',url+'%26x',
      remote+'/c/rc~123?project=abc',remote+'/invalid?project=abc',remote+'?project=rc%7E123',remote+'?project=OUTSIDE-OF-PROJECT',
      url.replace('.com/','.com.evil/'),url.replace('https://','https://a@'),url.replace('https:','http:'),
      url.replace('/remote','/x/../remote'),remote+'?project='+'a'.repeat(81)]) {
    assert.throws(()=>page.joinTarget(p),/项目 ID|Remote 项目/);
  }
  entry.value=url;
  assert.equal(page.joinTarget(p).environment,'abc');
  assert.equal(page.joinTarget(p,{environment:'saved'}).environment,'saved');
  assert.equal(page.joinTarget({...p,environment:'configured'}).environment,'configured');
  assert.throws(()=>page.joinTarget(p,{environment:url}),/项目 ID/);
  assert.throws(()=>page.joinTarget({...p,environment:url}),/项目 ID/);
});

function fixture(change=()=>{}) {
  const writes=[],calls=[];
  const {page,element,state}=setup(async(path,options)=>{
    calls.push([path,options.method,options.cache]);
    const session={workspace,guard,cloudLaunch:{...current}};
    change(state,session);
    return Response.json({mode:'naccount',configured:true,session});
  });
  Object.assign(state,{page:'pool',mode:'naccount',account:{workspace,guard,cloudLaunch:stale},
    builds:{nodes:[{node_id:id,online:false}],cloud_nodes:[{node_id:id,joined:false}],control:[]}});
  page.location.origin='https://example.test';
  page.navigator={clipboard:{writeText:async text=>writes.push(text)}};
  page.refreshAll=()=>{};
  const copy=()=>page.poolAction({dataset:{action:'pool-rejoin',id},setAttribute(){},removeAttribute(){}});
  return {copy,writes,calls,element};
}

test('rejoin uses fresh release pins without writing credentials, pairing or recovery',async()=>{
  const {copy,calls,writes}=fixture();
  await copy();
  assert.deepEqual(calls,[['/auth/session','GET','no-store']]);
  assert.equal(writes.length,1);
  const [cmd]=writes;
  assert.ok(cmd.includes('/orch-launch-'+current.bootstrap) && cmd.includes(current.node));
  assert.ok(cmd.includes('/w/'+workspace) && cmd.includes(`.orch/${id}/node.json`));
  assert.match(cmd,/device state missing[\s\S]*sha256sum -c -[\s\S]*--managed/);
  for(const secret of [guard,stale.node,stale.bootstrap,'--pair-code','orch_node_']) assert.ok(!cmd.includes(secret));
});

test('rejoin never falls back to cached assets after identity, navigation or device changes',async()=>{
  for(const change of [
    (_,s)=>{s.guard='z'.repeat(43);},(_,s)=>{s.workspace='0'.repeat(64);},
    (_,s)=>{delete s.cloudLaunch;},(_,s)=>{s.cloudLaunch.node='bad';},
    state=>{state.rev++;},state=>{state.auth++;},state=>{state.page='inbox';},
    state=>{state.builds.nodes[0].online=true;},state=>{state.builds.control=[{id,recovering:true}];},
  ]) {
    const {copy,writes,calls}=fixture(change);
    await copy();
    assert.equal(calls.length,1);
    assert.deepEqual(writes,[]);
  }
});

const codexId=`orch-cloud-codex_cloud-${'2'.repeat(32)}-asenvcfg_base`;
const thread='12345678-1234-4321-8901-123456789abc',link='https://chatgpt.com/local/'+thread;
async function copyCodex(bookmark,change=()=>{}) {
  const writes=[],calls=[];
  const {page,state}=setup(async(path,options)=>{
    calls.push([path,options.method]);
    change(state.builds);
    return Response.json({mode:'naccount',configured:true,session:{workspace,guard,cloudLaunch:current}});
  });
  Object.assign(state,{mode:'naccount',account:{workspace,guard,cloudLaunch:stale},builds:{
    nodes:[{node_id:codexId,online:false}],control:[{id:codexId,mode:'offline',link:bookmark}],
    cloud_nodes:[{node_id:codexId,provider:'codex_cloud',environment:'asenvcfg_base',joined:false}]}});
  page.location.origin='https://example.test';
  page.navigator={clipboard:{writeText:async text=>writes.push(text)}};
  page.refreshAll=()=>{};
  await page.poolAction({dataset:{action:'pool-codex-resume',id:codexId},setAttribute(){},removeAttribute(){}});
  assert.deepEqual(calls,[['/auth/session','GET']]);
  return writes;
}

test('Codex rejoin targets one existing thread, preserves literal remote Bash and requires existing device state',async()=>{
  for(const bookmark of [link,null]) {
    const [cmd]=await copyCodex(bookmark);
    assert.ok(cmd.includes(bookmark?`thread='${thread}'`:'thread="${ORCH_CODEX_THREAD:-}"'));
    assert.match(cmd,/codex exec --cloud resume "\$thread" - <<'ORCH_CODEX_STDIN'/);
    assert.ok(cmd.includes(`test -f "$HOME/.orch/${codexId}/node.json"`));
    assert.ok(cmd.includes(current.bootstrap) && cmd.includes(current.node) && !cmd.includes(guard));
    assert.doesNotMatch(cmd,/--env|codex cloud exec|--last|--pair-code|orch_node_|orch_cloud_/);
    assert.match(cmd,/device state missing[\s\S]*--managed\)\nORCH_CODEX_STDIN\n\)$/);
  }
});

test('Codex resume rejects wrong destinations, changed device state and mismatched environment',async()=>{
  for(const bad of [link+'?x',link+'#x',link+'\nexit',link.replace('chatgpt.com','example.com'),link.replace('/local/','/c/'),thread])
    assert.deepEqual(await copyCodex(bad),[]);
  for(const change of [b=>{b.nodes[0].online=true;},b=>{b.control[0].recovering=true;},b=>{b.control[0].mode='standby';},
    b=>{b.cloud_nodes[0].environment='other';},b=>{b.cloud_nodes[0].provider='muse_vm';}])
    assert.deepEqual(await copyCodex(link,change),[]);
});
