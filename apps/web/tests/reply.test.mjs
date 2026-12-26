import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { boot } from './page.mjs';

test('dist/index.html embeds mobile PWA manifest, current src bundle, and matching CSP hashes', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const html = read('../dist/index.html');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /rel="manifest" href="data:application\/manifest\+json,/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /Orchestrator 控制面/);
  assert.match(html, /data-auth-state="gate"/);
  assert.match(html, /id="naccount-landing" class="nm-home" hidden/);
  assert.match(html, /id="workspace-rail" hidden/);
  assert.match(html, /id="workspace-bar" hidden/);
  assert.doesNotMatch(html, /OPERATIONS\s*\/\s*01|DISPATCH\s*\/\s*02|INFRASTRUCTURE\s*\/\s*03|CONFIRM ACTION|WORKSPACE/);
  const theme = read('../src/theme.js');
  const app = '\n' + ['console.js','turn.js','inbox.js','events.js','operations.js','compute-plan.cjs','cloud-ops.js','cloud-projects.js','compute-workflow.js','resources.js','builds.js','compute-pool.js','identity.js','bindings.js']
    .map(name => read(`../src/${name}`)).join('\n') + '\n';
  const layoutCss = read('../src/layout.css');
  assert.equal(html.match(/<script id="theme-init">([\s\S]*?)<\/script>/)?.[1], theme);
  assert.equal(html.match(/<script id="console-app">([\s\S]*?)<\/script>/)?.[1], app);
  const styles = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.ok(styles.endsWith(layoutCss), 'dist/index.html stylesheet must end with src/layout.css');
  assert.ok(styles.includes(read('../src/compute-pool.css')));
  const hash = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1] ?? '';
  assert.ok(csp.includes(`script-src ${hash(theme)} ${hash(app)};`), 'CSP script-src hash mismatch');
  assert.ok(csp.includes(`style-src ${hash(styles)};`), 'CSP style-src hash mismatch');
});

test('submitReply binds the observed question and retry to the continuation', async () => {
  const calls = [];
  const { page, element } = boot({
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({ action:'reply',target:{task_id:'task_99',created_at_ms:42,state:'dispatched',
        assigned_node_id:'desk',session_id:'s',pending_question:null,attempt:{turn_count:3,retry_count:0}} }) };
    }
  });
  element('notice').dataset = {};
  element('reply-input').value = '  请使用 SQLite WAL 模式  ';
  const vm=await import('node:vm');
  vm.runInContext(`state.token='t'; state.mode='local-admin'; state.page='inbox'; state.opened='task_99'; state.synced=true;
       state.detail={task_id:'task_99',state:'awaiting_input',created_at_ms:42,retry_count:1,assigned_node_id:'desk',
         session:{turn_count:2,session_id:'s',pending_question:'数据库选型？'},
         req:{title:'数据库选型',payload:{kind:'agent_dispatch',agent:'codex',prompt:'check'}}};`,page);
  element('reply-input').listeners.get('input')();
  await page.submitReply();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/v1/tasks/task_99/turn-action');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { expected:{task_id:'task_99',created_at_ms:42,state:'awaiting_input',
    assigned_node_id:'desk',session_id:'s',pending_question:'数据库选型？',attempt:{turn_count:2,retry_count:1}},
    action:{kind:'reply',message:'请使用 SQLite WAL 模式'} });
  assert.equal(element('reply-input').value, '');
});
