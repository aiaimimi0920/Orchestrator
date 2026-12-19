import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './page.mjs';

test('switching tasks discards stale responses; overlapping polls append each event once', async () => {
  const pending = [];
  const { page, elements } = boot({
    fetch(url,{signal}) {
      if (!url.includes('/events?')) return Promise.resolve({ ok: false });
      return new Promise(resolve => pending.push({ url, signal,finish: rows => resolve({ ok: true, json: async () => rows }) }));
    }
  });
  const event = (seq, message) => ({ task_id:'two',seq, stream: 'stdout', message });
  const old = page.loadEvents('one');
  const current = page.loadEvents('two');
  const overlap = page.loadEvents('two');
  assert.equal(pending.length,2);
  assert.equal(pending[0].signal.aborted,true);
  assert.equal(current,overlap);
  pending[1].finish([event(3, 'current')]);
  pending[0].finish([event(80, 'stale')]);
  await Promise.all([old, current]);
  assert.equal(elements.get('events-log').textContent, '[#3 stdout] current');
  page.selectEventTask('one');
  const next = page.loadEvents('one');
  assert.match(pending[2].url, /\/one\/events\?after_seq=0&limit=64&tail=1$/);
  pending[2].finish([]);
  await next;
  assert.equal(elements.get('events-log').textContent, '暂无日志输出');
});

test('bounded latest window distinguishes omitted rows, global gaps and invalid receipts', async()=>{
  let rows=[],earlier=false;const urls=[];
  const {page,element}=boot({fetch:async url=>{
    urls.push(url);return {ok:true,headers:{get:()=>String(earlier)},json:async()=>rows};
  }});
  const event=(seq,message)=>({task_id:'t',seq,stream:'stdout',message});
  rows=[event(8,'earlier event'),event(41,'another event')];
  await page.loadEvents('t');
  const box=element('events-log'), status=element('log-status');
  assert.doesNotMatch(status.textContent,/省略/);
  rows=[event(48,'should not advance'),{...event(50,'cross-task'),task_id:'other'}];
  await page.loadEvents('t');
  assert.match(status.textContent,/不匹配/);
  assert.doesNotMatch(box.textContent,/advance|cross-task/);
  earlier=true; rows=[event(101,'recent message')];
  await page.loadEvents('t');
  assert.match(urls.at(-1),/after_seq=41&/);
  assert.match(status.textContent,/省略/);
  assert.doesNotMatch(box.textContent,/earlier event/);
  earlier=false;
  for(let n=0;n<10;n++){
    rows=Array.from({length:64},(_,i)=>event(102+64*n+i,'small'));
    await page.loadEvents('t');
  }
  assert.equal(box.textContent.split('\n').length,512);
  rows=Array.from({length:64},(_,i)=>event(742+i,'长'.repeat(16000)));
  await page.loadEvents('t');
  assert.ok(box.textContent.length<=256*1024);
  assert.match(box.textContent,/#805 /);
  Object.assign(box,{scrollHeight:300,scrollTop:0,clientHeight:100});
  rows=[event(806,'latest')]; const calls=urls.length;
  await page.loadEvents('t');
  assert.equal(urls.length,calls);
  assert.match(status.textContent,/暂停跟随/);
  box.scrollTop=200;
  await page.loadEvents('t');
  assert.match(box.textContent,/latest/);
});
