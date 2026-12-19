import test from 'node:test';
import assert from 'node:assert/strict';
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
