import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/identity.js', import.meta.url), 'utf8');
const consoleSource = readFileSync(new URL('../src/console.js', import.meta.url), 'utf8');
const workspace = 'a'.repeat(64);
const browser = {document:{addEventListener(){}}, window:{addEventListener(){}}};
const code = `app.${Date.now()+240000}.${'d'.repeat(43)}.${workspace}.` +
  '00000000-0000-4000-8000-000000000000.1.personal-0123456789abcdef|Judge|C:/node.exe';

test('personal handoff fills only the authenticated workspace and never grants on navigation', async () => {
  const field = {value:'', focus() {}}, calls = [];
  const location = { hash: '#settings/' + encodeURIComponent(code) };
  const state = {page:'settings', account:{workspace:'b'.repeat(64)}, rev:1};
  const ctx = vm.createContext({...browser, state, location, $:()=>field, val:()=>field.value,
    history:{replaceState:()=>{location.hash='#settings';}}, confirmAction:async()=>false,
    request:async(path)=>calls.push(path)});
  vm.runInContext(source,ctx);
  ctx.pendingEvaluator();
  assert.equal(field.value,'');
  assert.equal(location.hash,'#settings');
  state.account.workspace=workspace;
  location.hash='#settings/' + encodeURIComponent(code);
  ctx.pendingEvaluator();
  assert.equal(field.value,code);
  await ctx.authorizeCompute();
  assert.deepEqual(calls,[]);
});

test('pairing clipboard is fenced by account identity even after a successful reply', async () => {
  const state = {page:'settings', account:{workspace}, rev:1}, copied=[];
  const pairing_code='orch_pair_'+'c'.repeat(24);
  const ctx = vm.createContext({...browser, state, confirmAction:async()=>true, message:()=>{},
    navigator:{clipboard:{writeText:s=>copied.push(s)}},
    request:async()=>({pairing_code,expires_at_ms:Date.now()+300000})});
  vm.runInContext(source,ctx);
  await ctx.pairEvaluator();
  ctx.request=async()=>{state.rev++;return {pairing_code,expires_at_ms:Date.now()+300000};};
  await ctx.pairEvaluator();
  assert.deepEqual(copied,[workspace+'.'+pairing_code]);
});

test('revoke uses the guarded click revision, never a stale account or an interrupted confirmation', async () => {
  const list={children:[],replaceChildren(){this.children=[];},append(line){this.children.push(line);}};
  const row={project:'project',revision:'server-rev',enabled:true,limit:2,targets:[['personal-test','Judge','node']]};
  const calls=[];
  const document={...browser.document,createElement:()=>({append(...children){this.children=children;},
    setAttribute(){},removeAttribute(){}})};
  const state={page:'settings',account:{workspace},auth:1,rev:1};
  const ctx=vm.createContext({...browser,document,state,connected:()=>true,refreshAll(){},message(){},
    $:id=>id==='application-grants'?list:{open:false},request:async(path,options)=>{
      calls.push([path,options.body.project,options.body.revision]);
      return path.endsWith('/list') && calls.length===1?[row]:[];
    }});
  vm.runInContext(consoleSource.slice(consoleSource.indexOf('async function guarded(')),ctx);
  vm.runInContext(source,ctx);
  await ctx.guarded(null,ctx.listApplications);
  const revoke=list.children[0].children[1];
  ctx.confirmAction=async()=>false;
  await revoke.onclick();
  ctx.confirmAction=async()=>{state.rev++;return true;};
  await revoke.onclick();
  const account=state.account;
  ctx.confirmAction=async()=>{state.account={workspace};return true;};
  await revoke.onclick();
  ctx.confirmAction=async()=>true;
  await revoke.onclick();
  assert.equal(calls.length,1);
  state.account=account;
  await revoke.onclick();
  assert.deepEqual(calls,[['/auth/application/list',undefined,undefined],
    ['/auth/application/revoke',row.project,row.revision],['/auth/application/list',undefined,undefined]]);
  assert.equal(list.textContent,'暂无授权');
});
