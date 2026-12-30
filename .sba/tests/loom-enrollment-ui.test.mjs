import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = ['resources','cloud-ops'].map(name=>readFileSync(new URL(`../../apps/web/src/${name}.js`, import.meta.url),'utf8')).join('\n');
function ui({ mode = 'naccount', page = 'resources', looms = [], resourcesById = {}, failure, resourceFailure } = {}) {
  const markup = new Map(), visibility = new Map(), calls = [];
  const select = { value: '', dataset:{} }, state = { mode, page, tab: 'nodes', account: mode === 'naccount' ? { workspace: 'workspace-A' } : null, nodes: [] };
  const context = {
    state,
    $: () => select,
    val: id=>id==='task-kind'?'build_test':select.value,
    html: (id, value) => markup.set(id, value),
    show: (id, value) => visibility.set(id, value),
    text: () => {},
    esc: value => String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    dateTime: () => 'time',
    request: async path => {
      calls.push(path);
      if (path === '/v1/nodes') return [];
      if (path === '/v1/looms') {
        if (failure) throw failure;
        return { looms };
      }
      if (path.endsWith('/resources')) {
        if (resourceFailure) throw resourceFailure;
        const id = decodeURIComponent(path.split('/')[3]);
        return resourcesById[id] ?? { protocol: 'loom.domain_catalog.v1', loomId: id, state: 'registered', uplinkConnected: false, online: null, canExecute: false, catalogState: 'unavailable', catalogRevision: null, hosts: [] };
      }
      return { looms };
    },
  };
  runInNewContext(source, context);
  return { context, markup, visibility, calls, refresh: () => context.refreshResources(() => true) };
}
test('Native does not request Loom API and composer never uses registered Looms as candidates', async () => {
  const native = ui({ mode: 'local-admin' }); await native.refresh();
  assert.deepEqual(native.calls, ['/v1/nodes']); assert.equal(native.visibility.get('looms-section'), false);
  const compose = ui({ page: 'compose', looms: [{ loomId: 'registered-only' }] }); await compose.refresh();
  assert.deepEqual(compose.calls, ['/v1/nodes']); assert.doesNotMatch(compose.markup.get('task-pinned-node'), /registered-only/);
  assert.equal(compose.visibility.get('loom-output-field'),false);
});
test('registration-only view escapes labels and does not claim online/execution', async () => {
  const view = ui({ looms: [{ loomId: 'loom-test', label: '<script>', lastEnrolledAt: 1 }] });
  await view.refresh();
  assert.equal(view.visibility.get('looms-section'), true);
  assert.match(view.markup.get('looms-list'), /&lt;script&gt;/);
  assert.match(view.markup.get('looms-list'), /仅登记/);
  assert.match(view.markup.get('looms-list'), /未建立在线连接 · 未授权执行/);
  assert.match(view.markup.get('looms-list'), /尚未同步只读资源目录/);
  assert.equal(view.context.state.nodes.length, 0);
});
test('Loom read failure is explicit without hiding execution nodes or inventing an empty list', async () => {
  const failure = Error('unavailable'), view = ui({ failure });
  await assert.rejects(view.refresh(), failure);
  assert.match(view.markup.get('looms-list'), /读取失败/);
  assert.doesNotMatch(view.markup.get('looms-list'), /还没有登记/);
  assert.match(view.markup.get('nodes-list'), /还没有登记的设备/);
});
test('read-only resource catalog renders hosts, Otter session, connection state and escapes untrusted names without polluting nodes', async () => {
  const view = ui({
    looms: [{ loomId: 'loom-a', label: 'Home Loom', lastEnrolledAt: 1 }],
    resourcesById: {
      'loom-a': {
        protocol: 'loom.domain_catalog.v1',
        loomId: 'loom-a',
        state: 'registered',
        uplinkConnected: false,
        online: null,
        canExecute: false,
        catalogState: 'valid',
        catalogRevision: 4,
        hosts: [
          {
            hostId: 'h1',
            name: '<img onerror=1>',
            isLocal: false,
            online: true,
            apps: [{ appId: 'otter', displayName: '<Otter>', connected: true, executionState: 'idle' }],
            connections: [{ kind: 'device_session', state: '<active>', online: true }],
          },
        ],
      },
    },
  });
  await view.refresh();
  const list = view.markup.get('looms-list');
  assert.match(list, /修订 #4 · 1 项/);
  assert.match(list, /&lt;img onerror=1&gt;/);
  assert.match(list, /&lt;Otter&gt;（已连接 · idle）/);
  assert.match(list, /device_session（&lt;active&gt;）/);
  assert.match(list, /只读目录/);
  assert.equal(view.context.state.nodes.length, 0);

  const degraded = ui({ looms: [{ loomId: 'loom-a', label: 'Home Loom', lastEnrolledAt: 1 }], resourceFailure: Error('catalog down') });
  await degraded.refresh();
  assert.match(degraded.markup.get('looms-list'), /只读资源目录读取失败/);
  assert.match(degraded.markup.get('looms-list'), /Home Loom/);
});
test('identity reset immediately clears previous account Loom markup', () => {
  const consoleSource = readFileSync(new URL('../../apps/web/src/console.js', import.meta.url), 'utf8');
  const start = consoleSource.indexOf('function resetSession() {'), end = consoleSource.indexOf('\nasync function connect(', start);
  assert.ok(start >= 0 && end > start);
  const cleared = [], element = { value: '', open: false, replaceChildren: () => {} };
  const context = {
    state: { auth: 0, rev: 0 },
    refreshSeq: 0,
    $: () => element,
    Option: function () {},
    html: (id, value) => { if (value === '') cleared.push(id); },
    text: () => {},
    message: () => {},
    authValue: () => {},
    trackSubmission: value => { assert.equal(value,null); cleared.push('submission'); },
    clearSecrets: () => {},
    clearDetail: () => {},
    resetComposer: () => {},
    renderRoute: () => {},
  };
  element.reset = () => {};
  runInNewContext(consoleSource.slice(start, end), context);
  context.resetSession();
  assert.ok(cleared.includes('submission'));
  assert.ok(cleared.includes('artifact-history') && cleared.includes('artifact-live'));
  assert.equal(context.state.artifacts,null);
  assert.ok(cleared.includes('looms-list'));
  for (const id of ['build-resources','build-jobs','build-details','build-selected']) assert.ok(cleared.includes(id));
});

test('catalog permission controls only act after confirmation in the unchanged account',async()=>{
  const {context}=ui();
  const catalog={loomId:'loom-a',enrollmentGeneration:2,catalogAccess:{state:'allowed',expiresAt:123}};
  assert.match(context.catalogAccessControls(catalog),/停用并移除快照/);
  assert.doesNotMatch(context.catalogAccessControls({...catalog,catalogAccess:{state:'expired'}}),/<button/);
  assert.equal(context.catalogAccessControls({}), '');
  context.state.rev=1;
  let calls=0;
  context.request=async(path,{method})=>{calls++;assert.equal(path,'/v1/looms/loom-a/access/2');assert.equal(method,'DELETE');};
  context.confirmAction=async()=>{context.state.rev++;return true;};
  await context.catalogDecision('catalog-withdraw','loom-a',2);assert.equal(calls,0);
  context.confirmAction=async()=>true;
  await context.catalogDecision('catalog-withdraw','loom-a',2);assert.equal(calls,1);
});
