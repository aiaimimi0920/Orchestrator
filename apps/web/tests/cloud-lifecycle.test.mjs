import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

test('lifecycle consent names the exact device and cannot combine direct access or survive edits',async()=>{
  const pin=`orch-cloud-codex_cloud-${'a'.repeat(32)}-default`;
  const code=`life.${Date.now()+240000}.${'b'.repeat(35)}12345678.${pin}`;
  const fields={'cli-code':{value:code},'cli-direct':{checked:true}},calls=[];
  const ctx=vm.createContext({document:{addEventListener(){}},window:{addEventListener(){}},
    state:{page:'settings',account:{workspace:'c'.repeat(64),cloudLaunch:true},rev:1},
    $:id=>fields[id],val:id=>fields[id].value,validation:s=>{throw Error(s);},message(){},dateTime:String,
    request:async(path,{body})=>{calls.push([path,body.code,body.direct,body.remember_secs]);return {authorized:true,expires:Date.now()+50000};}});
  vm.runInContext(readFileSync(new URL('../src/identity.js',import.meta.url),'utf8'),ctx);
  await assert.rejects(ctx.authorizeCompute(),/不能附加直连/);
  fields['cli-direct'].checked=false;
  ctx.confirmAction=async(title,prompt)=>{
    assert.ok(prompt.includes(pin) && prompt.includes('12345678') && prompt.includes('待命可能计费'));
    fields['cli-code'].value+='x';return true;
  };
  await ctx.authorizeCompute();assert.deepEqual(calls,[]);
  fields['cli-code'].value=code;ctx.confirmAction=async()=>true;
  await ctx.authorizeCompute();assert.deepEqual(calls,[['/auth/compute/authorize',code,false,0]]);
});

test('renewal duration is shown and bound to a single standard-compute consent',async()=>{
  const code=`renew.604800.${Date.now()+240000}.${'d'.repeat(43)}`,fields={'cli-code':{value:code},'cli-direct':{checked:false}},calls=[];
  const ctx=vm.createContext({document:{addEventListener(){}},window:{addEventListener(){}},
    state:{page:'settings',account:{workspace:'e'.repeat(64),cloudLaunch:true},rev:1},
    $:id=>fields[id],val:id=>fields[id].value,validation:s=>{throw Error(s);},message(){},dateTime:String,
    request:async(path,{body})=>{calls.push([path,body.code,body.direct,body.remember_secs]);return {authorized:true,expires:Date.now()+50000};}});
  vm.runInContext(readFileSync(new URL('../src/identity.js',import.meta.url),'utf8'),ctx);
  ctx.confirmAction=async(title,prompt)=>{assert.ok(prompt.includes('7 天')&&prompt.includes('每小时轮换')&&prompt.includes('自然到期后仍可计算'));return true;};
  await ctx.authorizeCompute();assert.deepEqual(calls,[['/auth/compute/authorize',code,false,604800]]);
  fields['cli-code'].value=code;fields['cli-direct'].checked=true;await assert.rejects(ctx.authorizeCompute(),/不能附加直连/);
});
