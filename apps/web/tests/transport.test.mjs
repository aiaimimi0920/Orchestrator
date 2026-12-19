import assert from 'node:assert/strict';
import test from 'node:test';
import { boot } from './page.mjs';

test('Web refuses remote plaintext before fetch and never follows an API redirect',async()=>{
  const calls=[];
  const {page}=boot({fetch:async(path,init)=>{calls.push(init);return Response.json({ok:true});}});
  page.location.protocol='http:';
  for(const hostname of ['10.0.0.1','example.test','localhost.example.test','127.0.0.1.example.test','[::]']) {
    page.location.hostname=hostname;
    await assert.rejects(page.request('/auth/session'),/HTTPS/);
  }
  assert.equal(calls.length,0);
  for(const hostname of ['127.0.0.1','127.2.3.4','localhost','[::1]']) {
    page.location.hostname=hostname;
    assert.equal((await page.request('/auth/session')).ok,true);
  }
  Object.assign(page.location,{protocol:'https:',hostname:'example.test'});
  await page.request('/v1/tasks',{method:'POST',body:{title:'fixture'}});
  assert.equal(calls.length,5);
  assert.ok(calls.every(c=>c.mode==='same-origin' && c.redirect==='error'));
});

test('Web caps declared and streamed bytes and handles split UTF-8',async()=>{
  for(const declared of [true,false]) {
    let cancelled=false;
    const chunk=new Uint8Array(1024*1024);
    const stream=new ReadableStream({
      pull(controller){if(!declared) controller.enqueue(chunk);},
      cancel(){cancelled=true;}
    });
    const {page}=boot({fetch:async()=>new Response(stream,{headers:declared?{'Content-Length':'33554433'}:{}})});
    await assert.rejects(page.request('/v1/tasks'),/响应过大/);
    assert.equal(cancelled,true);
  }
  const bytes=new TextEncoder().encode('{"value":"中文"}');
  const {page}=boot({fetch:async()=>new Response(new ReadableStream({start(controller){
    for(const b of bytes) controller.enqueue(Uint8Array.of(b));
    controller.close();
  }}))});
  assert.equal((await page.request('/v1/tasks')).value,'中文');
});

test('Web preserves auth status without reflecting proxy bodies or JSON parser excerpts',async()=>{
  for (const status of [200,401,403,504]) {
    const {page}=boot({fetch:async()=>new Response('private-sentinel'.repeat(1200),{status})});
    await assert.rejects(page.request('/v1/tasks'),err=>!err.message.includes('private-sentinel') &&
      (status===200 ? err.message.includes('JSON') : err.status===status));
  }
});
