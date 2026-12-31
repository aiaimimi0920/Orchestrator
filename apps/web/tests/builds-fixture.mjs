import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {boot} from './page.mjs';

export function setup(fetch) {
  const fixture=boot({fetch}),{page}=fixture;
  for(const file of ['resources','builds','compute-pool']) vm.runInContext(readFileSync(new URL(`../src/${file}.js`,import.meta.url),'utf8'),page);
  const state=vm.runInContext('state',page);
  state.page='pool';
  Object.assign(page,{crypto:webcrypto,atob,btoa,TextEncoder});
  return {...fixture,state};
}

export function importFixture(fetch) {
  const fixture=setup(fetch),{page,state,element}=fixture;
  const cloud_imports=['codex_cloud','antigravity_remote','muse_vm'].map((provider,i)=>({
    provider,key:String(i+1).repeat(64),source:i?'preset':'configured',
    name:['Office <vm>','Antigravity','Muse'][i],environment:['office','outside-of-project','secure-vm'][i],
  }));
  Object.assign(state,{mode:'local-admin',token:'local',builds:{resources:[],jobs:[],nodes:[],cloud_imports}});
  const modal=element('pool-enroll');
  modal.showModal=()=>{modal.open=true;}; modal.close=()=>{modal.open=false;};
  element('build-add').reset=()=>{}; element('pool-submit').focus=element('pool-project').focus=()=>{};
  element('pool-submit').setAttribute=element('pool-submit').removeAttribute=()=>{};
  page.refreshAll=()=>{};
  return {...fixture,modal,cloud_imports};
}
