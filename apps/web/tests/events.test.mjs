import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('switching tasks discards stale responses; overlapping polls append each event once', async () => {
  const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  const elements = new Map();
  const pending = [];
  const page = vm.createContext({
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '' });
      return elements.get(id);
    } },
    location: { hostname: 'example.test' }, sessionStorage: { getItem() {} },
    fetch(url) {
      if (!url.includes('/events?')) return Promise.resolve({ ok: false });
      return new Promise(resolve => pending.push({ url, finish: rows => resolve({ ok: true, json: async () => rows }) }));
    }
  });
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], page);
  const event = (seq, message) => ({ seq, stream: 'stdout', message });
  const old = page.loadEvents('one');
  const current = page.loadEvents('two');
  const overlap = page.loadEvents('two');
  pending[2].finish([event(3, 'current')]);
  await overlap;
  pending[1].finish([event(3, 'current')]);
  pending[0].finish([event(80, 'stale')]);
  await Promise.all([old, current]);
  assert.equal(elements.get('events-log').textContent, '[#3 stdout] current');
  page.selectEventTask('one');
  const next = page.loadEvents('one');
  assert.match(pending[3].url, /\/one\/events\?after_seq=0$/);
  pending[3].finish([]);
  await next;
  assert.equal(elements.get('events-log').textContent, '暂无日志输出');
});
