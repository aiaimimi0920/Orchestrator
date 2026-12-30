import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/identity.js', import.meta.url), 'utf8');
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
