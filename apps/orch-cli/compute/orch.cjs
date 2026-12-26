#!/usr/bin/env node
'use strict';
const {connect,createClient}=require('./sdk.cjs');
const {parseArgs}=require('node:util');
const {manage,vault}=require('./login.cjs');

async function main() {
  const string={type:'string'},flag={type:'boolean'};
  const {values:v,positionals:[group,action,dir,...rest]}=parseArgs({allowPositionals:true,options:{
    release:flag,auto:flag,send:flag,gpu:flag,help:flag,arch:string,os:string,bin:string,packages:string,pin:string,budget:string,out:string
  }});
  const usage='orch login <https://host> | orch logout\norch compute plan|build <dir> [--release] [--bin NAME | --packages A,B] [--os linux] [--arch x86_64] [--gpu] [--pin ID] [--budget CENTS] [--out DIR] [--auto | --send]\norch compute fetch <task_id> [...] [--out DIR]\norch compute workspace <project_id> --pin ID [--release] [--send]';
  if(v.help) {console.log(usage);return;}
  if(group==='login' || group==='logout') {
    if(Object.keys(v).length || dir!==undefined || (group==='login'?!action:action!==undefined)) throw Error(usage);
    if(process.env.ORCH_COMPUTE_SESSION) throw Error('请先移除 ORCH_COMPUTE_SESSION，避免混用身份');
    return manage(group,action);
  }
  const existing=action==='workspace';
  if(group!=='compute' || !['plan','build','fetch','workspace'].includes(action) || !dir || (action!=='fetch' && rest.length) ||
      (action==='fetch' && Object.keys(v).some(k=>k!=='out')) ||
      (existing && (!v.pin || Object.keys(v).some(k=>!['release','pin','send'].includes(k)))) ||
      (action==='build'?(!!v.auto===!!v.send):(!existing && (v.auto||v.send))) || (v.budget!==undefined && !/^\d+$/.test(v.budget))) throw Error(usage);
  let auth;
  if(process.env.ORCH_COMPUTE_SESSION) {
    try {auth=JSON.parse(process.env.ORCH_COMPUTE_SESSION);} catch {throw Error('ORCH_COMPUTE_SESSION 无效');}
  } else auth=await (await vault()).read();
  if(!auth) throw Error('请先执行 orch login <https://host>');
  if(v.auto && !process.env.ORCH_COMPUTE_APPROVAL) throw Error('请先核准 plan 并设置 ORCH_COMPUTE_APPROVAL');
  const client=createClient(await connect(auth));
  const options={...v,packages:v.packages?.split(','),budget:v.budget===undefined?undefined:Number(v.budget),
    approval:v.auto?process.env.ORCH_COMPUTE_APPROVAL:undefined,progress:event=>console.error(JSON.stringify(event))};
  const result=existing?await client.workspaceBuild(dir,options):action==='fetch'?await client.fetchResults([dir,...rest],options):await client[action==='plan'?'review':'build'](dir,options);
  console.log(JSON.stringify(result,null,2));
  if(result.ok===false) process.exitCode=1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
