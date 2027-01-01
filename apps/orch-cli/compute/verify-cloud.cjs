// Repository acceptance tool. Only an explicit lifecycle plan may warm a standby launcher.
'use strict';
const {join}=require('node:path');
const {readFile}=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {parseArgs}=require('node:util');
const {createClient,connect,readInventory}=require('./sdk.cjs');
const {snapshot,provider}=require('./lifecycle.cjs');
const {vault}=require('./login.cjs');
const {sha,check,save}=require('./io.cjs');

const cargo={dir:join(__dirname,'cargo-probe'),files:['Cargo.lock','Cargo.toml','src/main.rs','src/probe.rs'],
  name:'orch-cloud-probe',marker:'orch-cloud-cargo:333338333350000'};
const single={dir:join(__dirname,'probe'),files:['main.rs'],marker:'orch-cloud-probe:42'};

async function heartbeat({request,signal},pin,launcher) {
  const deadline=Date.now()+90000;
  let first;
  do {
    const inv=launcher?await readInventory(request):null;
    if(inv) {
      const live=snapshot(inv,pin);
      check(live.state==='ready' && live.session===launcher && !live.r.intent,'心跳期间原启动器已变化，未分发');
    }
    const nodes=(inv?inv.nodes:await request('/v1/nodes')).filter(n=>n.node_id===pin);
    const n=nodes[0],stamp=n?.last_heartbeat_ms;
    check(nodes.length===1 && n.online===true && Number.isSafeInteger(n.metrics?.max_concurrency) && n.metrics.max_concurrency>0 &&
      Number.isSafeInteger(stamp) && Math.abs(Date.now()-stamp)<=90000,
      '指定设备未连接或心跳已过期');
    first??=stamp;
    check(stamp>=first,'设备心跳时间回退');
    if(stamp>first) return [first,stamp];
    await delay(3000,null,{signal});
  } while(Date.now()<deadline);
  throw Error('未观察到指定设备的新心跳');
}

async function artifact(report,pin,id,{name,marker}=cargo) {
  const t=report.tasks[0];
  if(!report.ok && t?.id===id && t.node_id===pin && t.task_state==='succeeded' && t.exit_code===0)
    throw Error(`编译已成功，取回未完成（${t.error}），请核对原任务 ${id}，不要重新提交`);
  check(report.ok && report.tasks.length===1 && t.node_id===pin && t.name===name && t.id===id &&
    t.state==='succeeded' && t.exit_code===0 && t.file===id+'.bin','编译或回传未确认，请核对原任务 '+id);
  const data=await readFile(join(report.folder,t.file));
  check(data.length===t.bytes && sha(data)===t.sha256,'落盘产物校验失败');
  check(data.length>=64 && data.subarray(0,7).equals(Buffer.from('7f454c46020101','hex')) &&
    [2,3].includes(data.readUInt16LE(16)) && data.readUInt16LE(18)===62 && data.includes(marker),
    '未找到预期的 x86_64 ELF 头或探针标记');
  return data;
}

// Muse can hold the launcher's HTTPS poll for approval while WSS stays live.
// Wait only on inventory, never retry source transfer or a submission.
async function waitMuse(client,pin,signal,progress) {
  const deadline=Date.now()+90000;
  let last;
  for(;;) {
    signal?.throwIfAborted();
    const rows=(await client.cloudStatus()).find(g=>g.provider==='muse_vm')?.devices.filter(d=>d.node_id===pin);
    const d=rows?.[0];
    check(rows?.length===1 && d.joined && d.status==='ready','Muse 原设备未就绪，未发送源码');
    if(d.rustProbeReady) return;
    const reason=d.rustProbeBlocker,remaining=deadline-Date.now();
    check(['capacity_or_policy','launcher_session'].includes(reason) && remaining>0,
      `Muse 未就绪：${reason}，请核对原机外联审批与容量，未发送源码`);
    if(last!==reason) progress?.({waitingFor:reason,node_id:pin});
    last=reason;
    await delay(Math.min(4000,remaining),null,{signal});
    check(Date.now()<deadline,'等待 Muse 控制连接超时，未发送源码');
  }
}

async function verifyCloud(transport,{pin,approval,out,progress,rustc=false,lifecycle=false}) {
  check(provider(pin),'请指定完整的云设备编号');
  check(typeof lifecycle==='boolean' && typeof rustc==='boolean','验收参数无效');
  const client=createClient(transport),options={pin,arch:'x86_64',release:true};
  const muse=rustc && provider(pin)==='muse_vm';
  if(lifecycle) Object.assign(options,{wake:true,sleepAfter:true,requireStandby:true});
  else if(approval && muse) await waitMuse(client,pin,transport.signal,progress);
  const {dir,files}=rustc?single:cargo;
  const plan=await client.review(dir,options);
  check(plan.files.join('|')===files.join('|') && plan.targets.length===1 && plan.targets[0].node_id===pin &&
    plan.targets[0].task.payload.command===(rustc?'rustc':'cargo') &&
    plan.targets[0].name===(rustc?'build-'+plan.key:cargo.name),'请核对探针文件和固定设备');
  if(!approval) {
    const {origin,digest,bytes,approval:token}=plan;
    const {task,cents}=plan.targets[0];
    return {origin,pin,files,digest,bytes,task,cents,approval:token,...(lifecycle?{lifecycle:plan.lifecycle}:{})};
  }
  check(typeof out==='string' && out.trim(),'请指定验收输出目录');
  let beats,warm,launcher;
  const original=async()=>snapshot(await readInventory(transport.request),pin);
  if(lifecycle) options.afterWake=async wake=>{
    if(muse) await waitMuse(client,pin,transport.signal,progress);
    const live=await original();
    check(live.state==='ready' && /^[a-f0-9]{32}$/.test(live.session),'唤醒后未确认原启动器，未分发');
    launcher=live.session;
    warm=wake;
    beats=await heartbeat(transport,pin,launcher);
  };
  else beats=await heartbeat(transport,pin);
  // build recomputes the exact reviewed fingerprint (including the launcher
  // session, command and source digest) before any transfer or approval.
  const build=await client.build(dir,{...options,approval,out,progress});
  const {id,bytes,sha256}=build.tasks[0];
  // review generates a fresh key; both downloads must use the approved build's name.
  const expected=rustc?{name:'build-'+build.key,marker:single.marker}:cargo;
  const data=await artifact(build,pin,id,expected);
  const confirmStandby=async()=>{
    const state=await original();
    check(state.state==='standby' && state.session===launcher,'未确认原启动器待命：'+id);
  };
  if(lifecycle) {
    check(warm?.changed && warm.state==='ready' && build.lifecycle?.changed && build.lifecycle.state==='standby',
      `编译已完成，休眠未确认，请核对原任务 ${id}，不要重新提交`);
    await confirmStandby();
  }
  const again=await client.fetchResults([id],{out});
  check(again.folder!==build.folder && data.equals(await artifact(again,pin,id,expected)),'原任务复取内容不一致');
  const receipt={origin:transport.origin,pin,beats,id,digest:build.digest,bytes,sha256,folder:build.folder,refetched:again.folder};
  if(lifecycle) {
    await confirmStandby();
    receipt.lifecycle={warm,sleep:build.lifecycle,launcherHash:sha(launcher),refetchedInStandby:true};
  }
  if(rustc || lifecycle) {
    const logs=await readFile(join(build.folder,id+'.events.json'));
    check(logs.equals(await readFile(join(again.folder,id+'.events.json'))),'原任务复取日志不一致：'+id);
    const events=JSON.parse(logs);
    check(events.length<64,'日志可能已截断，无法确认唯一启动：'+id);
    const starts=events.filter(e=>e.stream==='system' && e.message.startsWith('Started on node '));
    check(starts.length===1 && starts[0].message===`Started on node '${pin}'`,'未确认原机唯一一次启动：'+id);
    const output=rustc?expected.name:`orch-out-${build.key}/release/${expected.name}`;
    Object.assign(receipt,{output,eventsSha256:sha(logs),startedSeq:starts[0].seq});
  }
  await save(join(build.folder,'verified.json'),JSON.stringify(receipt,null,2)+'\n');
  return receipt;
}

async function main() {
  const {values:{pin,auto,out,rustc,lifecycle}}=parseArgs({options:{pin:{type:'string'},auto:{type:'boolean'},out:{type:'string'},rustc:{type:'boolean'},lifecycle:{type:'boolean'}}});
  const approval=auto && process.env.ORCH_COMPUTE_APPROVAL;
  check(pin && (auto?approval && out:out===undefined),'用法：verify-cloud.cjs --pin ID [--rustc] [--lifecycle] [--auto --out DIR]，执行须设置 ORCH_COMPUTE_APPROVAL');
  const auth=await (await vault()).read();
  check(auth,'请先执行 orch login <https://host>');
  const result=await verifyCloud(await connect(auth),{pin,approval,out,rustc,lifecycle,progress:event=>console.error(JSON.stringify(event))});
  console.log(JSON.stringify(result,null,2));
}
if(require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={verifyCloud,artifact,heartbeat};
