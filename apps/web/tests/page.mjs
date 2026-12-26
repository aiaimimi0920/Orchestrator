import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
export function boot({ localStorage, fetch = async () => ({ ok: false }) } = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', textContent: '', listeners: new Map(), dataset: {},
      addEventListener(type, fn) { this.listeners.set(type, fn); },
    });
    return elements.get(id);
  }
  const document = Object.assign(element('document'), {
    documentElement: { dataset: {} }, getElementById: element,
  });
  const page = vm.createContext({
    document, location: { protocol:'https:', hostname: 'example.test' }, localStorage,
    sessionStorage: { getItem() {} }, AbortSignal, AbortController, TextDecoder,
    async fetch(...args) {
      const reply=await fetch(...args);
      if(reply instanceof Response) return reply;
      // Older UI fixtures describe JSON values. Use a real stream for the
      // production decoder while preserving per-test response headers.
      const body=reply.ok?JSON.stringify(await reply.json()):await reply.text?.();
      const resp=new Response(body,{status:reply.status??(reply.ok?200:500)});
      return reply.headers?{ok:resp.ok,status:resp.status,headers:reply.headers,body:resp.body}:resp;
    },
  });
  // Isolated logic only; the browser suite exercises full DOM startup.
  const theme=html.match(/<script id="theme-init">([\s\S]*?)<\/script>/)[1];
  vm.runInContext(theme, page); vm.runInContext('bindThemePicker()',page);
  for (const name of ['console.js','turn.js','inbox.js','events.js','operations.js','compute-plan.cjs','cloud-ops.js','cloud-projects.js','compute-workflow.js'])
    vm.runInContext(readFileSync(new URL(`../src/${name}`,import.meta.url),'utf8'),page);
  return { elements, element, document, page };
}
