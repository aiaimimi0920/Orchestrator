#!/usr/bin/env node
'use strict';
const {connect,createClient}=require('./sdk.cjs');
const {parseArgs}=require('node:util');
const {manage,refresh,vault}=require('./login.cjs');
const {readCheckpoint}=require('./finish.cjs');

async function main() {
  const string={type:'string'},flag={type:'boolean'};
  const {values:v,positionals:[group,action,dir,...rest]}=parseArgs({allowPositionals:true,options:{
    release:flag,auto:flag,send:flag,gpu:flag,help:flag,arch:string,os:string,bin:string,packages:string,pin:string,budget:string,out:string,
    lifecycle:string,'renew-for':string,wake:flag,'sleep-after':flag,status:flag,handoff:flag,'after-exit':string,'on-demand':flag
  }});
  const usage='orch login <https://host> [--lifecycle ID | --renew-for 1d|7d|30d] | orch logout\norch compute cloud\norch compute warm|sleep|watch-reconnect --pin ID\norch compute plan|build <dir> [--release] [--bin NAME | --packages A,B] [--os linux] [--arch x86_64] [--gpu] [--pin ID [--wake] [--sleep-after]] [--budget CENTS] [--out DIR] [--auto | --send]\norch compute fetch <task_id> [...] [--out DIR]\norch compute finish <original_build_dir> [--status | --out DIR]\norch compute workspace <project_id> --pin ID [--release] [--send]';
  const cold=group==='compute' && action==='cold-start';
  const coldGrant=cold?process.env.ORCH_COLD_GRANT:undefined;
  delete process.env.ORCH_COLD_GRANT; // Do not pass an operator permit to vault helpers or workers.
  const coldUsage='orch compute cold-start --pin ID [--auto | --status]';
  const resume=group==='compute' && action==='resume-session';
  const resumeUsage='orch compute resume-session --pin ID [--handoff [--after-exit VERIFIED_NONCE]]';
  const demandUsage='orch scheduler serve|status [KEY]|inspect ID|stop\norch compute plan|build <dir> --on-demand --pin ID [--release] [--bin NAME] [--budget CENTS] [build: --auto [--out DIR]]';
  if(v.help) {console.log([usage,coldUsage,resumeUsage,demandUsage].join('\n'));return;}
  if(group==='scheduler' || v['on-demand']) {
    const service=require('./scheduler.cjs');
    if(rest.length || process.env.ORCH_COMPUTE_SESSION) throw Error(demandUsage);
    if(group==='scheduler') {
      if(Object.keys(v).length) throw Error(demandUsage);
      const result=await service.command(action,dir);
      if(result) print(result,true);
      return;
    }
    const build=action==='build';
    if(group!=='compute' || !dir || !v.pin || (!build && action!=='plan') || build!==!!v.auto ||
      (v.out!==undefined && (!build || !v.out)) || (v.budget!==undefined && !/^\d+$/.test(v.budget)) ||
      Object.keys(v).some(k=>!['on-demand','auto','pin','release','os','arch','budget','bin','out'].includes(k))) throw Error(demandUsage);
    const {pin,release,os,arch,bin}=v;
    const opts={pin,release,os,arch,bin,budget:v.budget===undefined?undefined:Number(v.budget)};
    return print(build?await service.enqueue(service.home(),dir,opts,process.env.ORCH_COMPUTE_APPROVAL,v.out):
      await createClient(await service.transport()).reviewDemand(dir,opts));
  }
  if((v.handoff && !resume) || (v['after-exit']!==undefined && !v.handoff)) throw Error(resumeUsage);
  if(group==='login' || group==='logout') {
    if(Object.keys(v).some(k=>group==='login'?!['lifecycle','renew-for'].includes(k):true) || dir!==undefined || (group==='login'?!action:action!==undefined)) throw Error(usage);
    if(process.env.ORCH_COMPUTE_SESSION) throw Error('请先移除 ORCH_COMPUTE_SESSION，避免混用身份');
    return manage(group,action,v.lifecycle,v['renew-for']);
  }
  const existing=action==='workspace';
  const power=['warm','sleep','watch-reconnect'].includes(action);
  if(resume) {
    if(!v.pin || dir!==undefined || Object.keys(v).some(k=>!['pin','handoff','after-exit'].includes(k))) throw Error(resumeUsage);
  } else if(cold) {
    if(!v.pin || dir!==undefined || (v.auto && v.status) || Object.keys(v).some(k=>!['pin','auto','status'].includes(k))) throw Error(coldUsage);
    if(!coldGrant) throw Error('未配置独立运维预授权 ORCH_COLD_GRANT，不启动厂商实例');
  } else if(group!=='compute' || v.lifecycle!==undefined || (!power && !['cloud','plan','build','fetch','finish','workspace'].includes(action)) ||
      (power?dir!==undefined || !v.pin || Object.keys(v).length!==1:action==='cloud'?dir!==undefined || Object.keys(v).length:!dir) || (action!=='fetch' && rest.length) || (v.status && action!=='finish') ||
      ((v.wake || v['sleep-after']) && !v.pin) ||
      (['fetch','finish'].includes(action) && Object.keys(v).some(k=>k!=='out' && k!=='status')) ||
      (existing && (!v.pin || Object.keys(v).some(k=>!['release','pin','send'].includes(k)))) ||
      (action==='build'?(!!v.auto===!!v.send):(!existing && (v.auto||v.send))) || (v.budget!==undefined && !/^\d+$/.test(v.budget))) throw Error(usage);
  if(action==='finish') {
    const {record}=await readCheckpoint(dir);
    if(record.background) {
      if(v.out!==undefined) throw Error('后台收尾使用原构建目录，不接受 --out');
      const worker=require('./finish-worker.cjs');
      return print(await worker[v.status?'status':'resume'](dir),v.status);
    }
    if(v.status) throw Error('此构建没有后台收尾状态');
  }
  let auth;
  if(process.env.ORCH_COMPUTE_SESSION) {
    if(action==='build' && v['sleep-after']) throw Error('后台收尾需要已保存的计算授权，不接受 ORCH_COMPUTE_SESSION');
    try {auth=JSON.parse(process.env.ORCH_COMPUTE_SESSION);} catch {throw Error('ORCH_COMPUTE_SESSION 无效');}
  } else auth=await (await vault()).read();
  if(!auth) throw Error('请先执行 orch login <https://host>');
  if(auth.expires<=Date.now() && auth.refreshToken) {
    const next=await refresh(auth);
    if(!process.env.ORCH_COMPUTE_SESSION) {
      const store=await vault();
      if((await store.read())?.token!==auth.token) throw Error('计算身份已变更');
      await store.write(next);
    }
    auth=next;
  }
  if(cold) return print(await require('./cold-operator.cjs').runCold(await connect(auth),v.pin,coldGrant,v));
  if(resume) return print(await require('./session-resume.cjs').run(await connect(auth),v.pin,
    v.handoff?event=>console.error(JSON.stringify(event)):undefined,undefined,v['after-exit']));
  if(v.auto && !process.env.ORCH_COMPUTE_APPROVAL) throw Error('请先核准 plan 并设置 ORCH_COMPUTE_APPROVAL');
  const client=createClient(await connect(auth));
  if(action==='cloud') return console.log(JSON.stringify(await client.cloudStatus(),null,2));
  if(action==='watch-reconnect') return print(await client.watchReconnect(v.pin,event=>console.error(JSON.stringify(event))));
  if(power) return console.log(JSON.stringify(await client.power(action,v.pin),null,2));
  const options={...v,sleepAfter:v['sleep-after'],packages:v.packages?.split(','),budget:v.budget===undefined?undefined:Number(v.budget),
    approval:v.auto?process.env.ORCH_COMPUTE_APPROVAL:undefined,progress:event=>console.error(JSON.stringify(event))};
  if(action==='build' && options.sleepAfter) options.background=await require('./finish-worker.cjs').background(auth,v.pin);
  const result=existing?await client.workspaceBuild(dir,options):action==='fetch'?await client.fetchResults([dir,...rest],options):action==='finish'?await client.finish(dir,options):await client[action==='plan'?'review':'build'](dir,options);
  print(result);
}
function print(result,statusOnly) {
  console.log(JSON.stringify(result,null,2));
  if(statusOnly) return;
  if(result.ok===false) process.exitCode=1;
  else if(result.lifecycle && ['unconfirmed','blocked','expired'].includes(result.lifecycle.state)) process.exitCode=2;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
