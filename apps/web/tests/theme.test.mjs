import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { boot } from './page.mjs';

test('first visit is dark, theme switches in place and survives a reload without storing credentials', () => {
  const values = new Map();
  const localStorage = { getItem: key => values.get(key), setItem: (key, v) => values.set(key, v) };
  const { document, element } = boot({ localStorage });
  const select = element('theme-mode');
  assert.equal(document.documentElement.dataset.neuroMode, 'dark');
  assert.equal(select.value, 'dark');
  element('token').value = 'test-only';
  element('task-title').value = '未提交的草稿';
  select.value = 'light';
  select.listeners.get('change')();
  assert.equal(document.documentElement.dataset.neuroMode, 'light');
  assert.equal(element('task-title').value, '未提交的草稿');
  assert.equal(element('token').value, 'test-only');
  assert.deepEqual([...values], [['orch_console_theme', 'light']]);
  const next = boot({ localStorage });
  assert.equal(next.element('theme-mode').value, 'light');
  next.element('theme-mode').value = 'dark';
  next.element('theme-mode').listeners.get('change')();
  assert.equal(boot({ localStorage }).element('theme-mode').value, 'dark');
});

test('invalid or blocked preferences use dark; the picker still works without storage', () => {
  const fail = () => { throw Error('Storage denied'); };
  for (const getItem of [() => 'other', fail]) {
    const { element, document } = boot({ localStorage: { getItem, setItem: fail } });
    assert.equal(element('theme-mode').value, 'dark');
    element('theme-mode').value = 'light';
    element('theme-mode').listeners.get('change')();
    assert.equal(document.documentElement.dataset.neuroMode, 'light');
  }
});

test('renderRoute enforces login gate across every workspace hash including #settings until authenticated', () => {
  const { page, document, element } = boot();
  const pages = ['login', 'inbox', 'compose', 'resources', 'settings'].map(id => {
    const el = element(`page-${id}`);
    el.dataset = { page: id };
    return el;
  });
  for (const id of ['workbench', 'page-inbox', 'session-dot']) element(id).classList = { toggle() {} };
  document.querySelectorAll = selector => selector === '[data-page]' ? pages : [];
  document.querySelector = () => ({ hidden: false, focus() {} });
  Object.assign(page.location, { origin: 'https://orch.yamiyu.com', hash: '#settings' });
  const vmState = vm.runInContext('state', page);
  vmState.mode = 'naccount';

  for (const hash of ['#settings', '#resources/mcp', '#compose', '#inbox', '#task/t1']) {
    page.location.hash = hash;
    page.renderRoute();
    assert.equal(document.documentElement.dataset.authState, 'gate');
    assert.equal(element('workspace-rail').hidden, true);
    assert.equal(element('workspace-bar').hidden, true);
    assert.equal(element('naccount-landing').hidden, false);
    assert.equal(element('page-login').hidden, false);
    assert.equal(element('page-settings').hidden, true);
    assert.equal(element('page-inbox').hidden, true);
  }

  page.refreshAll = async () => {};
  vmState.account = { workspace: 'a'.repeat(64), guard: 'g'.repeat(43), label: 'alice@example.com' };
  page.location.hash = '#settings';
  page.renderRoute();
  assert.equal(document.documentElement.dataset.authState, 'ready');
  assert.equal(element('workspace-rail').hidden, false);
  assert.equal(element('workspace-bar').hidden, false);
  assert.equal(element('naccount-landing').hidden, true);
  assert.equal(element('page-login').hidden, true);
  assert.equal(element('page-settings').hidden, false);
});

test('collapsible rail persists cleanly and degrades safely when storage is blocked', () => {
  const values = new Map();
  const localStorage = { getItem: key => values.get(key), setItem: (key, v) => values.set(key, v) };
  const { page, document } = boot({ localStorage });
  assert.equal(document.documentElement.dataset.rail, undefined);
  page.toggleRailCollapsed();
  assert.equal(document.documentElement.dataset.rail, 'collapsed');
  assert.equal(values.get('orch_rail_collapsed'), '1');
  const next = boot({ localStorage });
  assert.equal(next.document.documentElement.dataset.rail, 'collapsed');
  next.page.toggleRailCollapsed();
  assert.equal(next.document.documentElement.dataset.rail, undefined);
  assert.equal(values.get('orch_rail_collapsed'), '0');
});
