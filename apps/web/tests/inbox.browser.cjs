// One destructive UI walkthrough, only on the disposable QA instance on 4893.
async page => {
  if(new URL(page.url()).origin!=='http://127.0.0.1:4893') throw Error('isolated QA Hub on port 4893 required');
  await page.setViewportSize({width:1280,height:800});
  const check=(ok,why)=>{if(!ok)throw Error(why);};
  const waitText=(id,str)=>page.waitForFunction(([id,s])=>document.getElementById(id).textContent.includes(s),[id,str]);
  const nav=async(id)=>{await page.locator(`[data-nav="${id}"]`).click();await page.locator(`#page-${id}:visible`).waitFor();};
  const click=async(action)=>{await page.locator(`button[data-action="${action}"]:visible`).click();};
  const auth={Authorization:'Bearer orch_dev_admin_token_change_me'};
  const api=async(path)=>{const r=await page.request.get(`http://127.0.0.1:4893/v1/${path}`,{headers:auth});check(r.ok(),`GET ${path}`);return r.json();};
  const makeGate=await page.request.post('http://127.0.0.1:4893/v1/tasks',{headers:auth,data:{title:'审批检查 · '+Date.now(),project_id:'inbox-preview',
    requires_approval:true,payload:{kind:'build_test',command:'node',args:['--version'],env:{}}}});
  check(makeGate.ok(),'cannot seed isolated approval');const recordGate=await makeGate.json();
  const home=await api('task-inbox');
  const gate=home.tasks.find(t=>t.id===recordGate.task_id), bad=home.tasks.find(t=>t.state==='failed');
  check(gate&&bad,'fresh fixtures required');
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.locator('#login-card:visible').waitFor();
  check(await page.locator('#workspace-rail').isHidden() && await page.locator('#workspace-bar').isHidden(),
    'workspace chrome leaked before admin login');
  await page.goto('http://127.0.0.1:4893/#settings');
  await page.locator('#login-card:visible').waitFor();
  check(await page.locator('#page-settings').isHidden() && await page.locator('#workspace-rail').isHidden(),
    'settings leaked before admin login');
  await page.goto('http://127.0.0.1:4893/');
  await page.locator('#token:visible').fill('orch_dev_admin_token_change_me');
  await page.getByRole('button',{name:'连接并查看任务'}).click();
  await page.locator('#workspace-rail:visible').waitFor();
  await nav('inbox'); await click('refresh'); await page.locator(`a[href="#task/${gate.id}"]`).click(); await waitText('detail-title',gate.title);
  await click('reject');check(await page.getByRole('dialog').isVisible(),'missing destructive confirmation');
  await page.keyboard.press('Escape');check((await api(`tasks/${gate.id}`)).state==='awaiting_approval','Escape mutated approval');
  check(await page.locator('[data-action="reject"]').evaluate(el=>el===document.activeElement),'Escape did not restore focus');
  await click('approve');await waitText('notice','已批准调度');
  check((await api(`tasks/${gate.id}`)).state==='queued','approval must be queued, not executed on an offline node');
  await page.getByRole('button',{name:'筛选待核查失败'}).click();await waitText('detail-title',bad.title);
  await waitText('detail-result','退出码 2');await waitText('events-log','region');
  await page.setViewportSize({width:320,height:750});
  check(!await page.locator('#inspector').isVisible(),'mobile should start with only the list');
  await page.locator('.task-row').filter({hasText:bad.title}).click();
  // The fragment changes before the hashchange handler applies the mobile layout.
  await page.waitForURL(url=>url.hash==='#task/'+encodeURIComponent(bad.id));
  await page.locator('#workbench.opened #inspector').waitFor({state:'visible'});
  await page.locator('.queue-pane').waitFor({state:'hidden'});
  await waitText('detail-title',bad.title);
  check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile detail horizontal overflow');
  await click('review');await waitText('detail-status','已核查');await page.reload();await waitText('detail-status','已核查');
  check(!(await api('task-inbox')).tasks.some(t=>t.id===bad.id),'reviewed failure still in attention');
  await click('reopen');await page.locator('button[data-action="review"]:visible').waitFor();
  check((await api('task-inbox')).tasks.some(t=>t.id===bad.id),'reopened failure missing');
  await click('clone');await page.locator('#task-title:visible').waitFor();
  check(await page.locator('#task-args').inputValue()==='check.cjs','lost failed task arguments');
  await page.getByLabel('任务标题',{exact:true}).fill('浏览器验收 · 新任务');
  await page.locator('#task-args').fill('--version\n保留 参数空格');await page.locator('#task-approval').check();
  await page.getByRole('button',{name:'创建并跟踪任务'}).click();
  await waitText('detail-title','浏览器验收 · 新任务');const copy=decodeURIComponent(new URL(page.url()).hash.slice(6));
  const record=await api(`tasks/${copy}`);
  check(copy!==bad.id && record.req.payload.args[1]==='保留 参数空格' && record.req.project_id==='inbox-preview' && record.state==='awaiting_approval','incorrect copied request');
  check((await api(`tasks/${bad.id}`)).state==='failed','original mutated');
  await click('reject');await page.locator('#decision-reason').fill('浏览器验收：不执行副本');
  await page.locator('#decision-apply').click();await waitText('detail-status','已取消');
  check((await api(`tasks/${copy}`)).summary==='浏览器验收：不执行副本','decision not persisted');
  // Hold back a real committed receipt while the operator starts drafting.
  await nav('compose');
  await page.locator('#task-title').fill('慢回执 · 审批');
  await page.locator('#task-cmd').fill('node');
  await page.locator('#task-args').fill('--version');
  await page.locator('#task-approval').check();
  const saved=Promise.withResolvers(),release=Promise.withResolvers();
  await page.route('**/v1/task-submissions',async route=>{
    const response=await route.fetch();
    saved.resolve((await response.json()).task);
    await release.promise;
    await route.fulfill({response});
  },{times:1});
  try {
    await page.getByRole('button',{name:'创建并跟踪任务'}).click();
    const t=await Promise.race([saved.promise,page.waitForTimeout(6000).then(()=>{throw Error('missing submission');})]);
    check(t.state==='awaiting_approval'&&t.req.max_retries===0&&t.req.retry_on_disconnect===false,'ordinary task must not automatically replay');
    await page.locator('#task-title').fill('别清掉的新草稿');
  } finally {release.resolve();}
  await waitText('notice','已保留后续编辑的草稿');
  check(await page.locator('#task-title').inputValue()==='别清掉的新草稿'&&new URL(page.url()).hash==='#compose','late receipt cleared the next draft');
  // Simulate a proxy losing a committed response, not a failed write.
  let lost;
  await page.route('**/v1/task-submissions',async route=>{
    const response=await route.fetch();lost=(await response.json()).task;
    await route.fulfill({status:504,body:'upstream timeout'});
  },{times:1});
  await page.getByRole('button',{name:'创建并跟踪任务'}).click();
  await waitText('notice','不要重复提交');
  check((await api('tasks/'+lost.task_id)).state==='awaiting_approval','lost write did not commit');
  check(await page.locator('#task-title').inputValue()==='别清掉的新草稿','lost receipt cleared draft');
  await page.locator('#task-title').fill('提交之后的编辑');
  await page.getByRole('button',{name:'创建并跟踪任务'}).click();
  await waitText('notice','当前草稿未发送');
  await page.locator('#task-title').fill(lost.req.title);
  await page.getByRole('button',{name:'创建并跟踪任务'}).click();
  await waitText('detail-title',lost.req.title);
  check(new URL(page.url()).hash==='#task/'+lost.task_id,'retry selected a different task');
  check((await api('tasks')).filter(t=>t.req.title===lost.req.title).length===1,'duplicate after committed 504');
  await nav('compose');
  await page.locator('#task-title').fill('刷新后只读核对');
  await page.locator('#task-cmd').fill('node');
  await page.locator('#task-approval').check();
  await page.route('**/v1/task-submissions',async route=>{
    lost=(await (await route.fetch()).json()).task;
    await route.fulfill({status:504,body:'upstream timeout'});
  },{times:1});
  await page.getByRole('button',{name:'创建并跟踪任务'}).click();
  await waitText('notice','不要重复提交');
  await page.reload();
  await page.locator('#pending-submission:visible').waitFor();
  await click('lookup-submission');
  await waitText('detail-title',lost.req.title);
  check(new URL(page.url()).hash==='#task/'+lost.task_id,'lookup after reload did not recover task');
  await nav('compose');
  await page.getByText('使用两步工具链检查模板',{exact:true}).click();
  let graph;
  await page.route('**/v1/workflow-submissions',async route=>{
    const response=await route.fetch();
    graph=(await response.json()).workflow;
    await route.fulfill({status:504,body:'upstream timeout'});
  },{times:1});
  await click('dag');
  await page.locator('#decision-apply').click();
  await waitText('notice','不要重复提交');
  check(graph.tasks[0].state==='queued' && graph.tasks[1].state==='blocked_by_dependencies','workflow did not commit');
  await page.reload();
  await waitText('pending-description','工作流');
  await click('lookup-submission');
  await waitText('notice','已核对原工作流');
  await waitText('detail-title','工具链检查 · rustc');
  check(new URL(page.url()).hash==='#task/'+graph.step_task_ids.rustc,'DAG lookup selected another root');
  check((await api('tasks')).filter(t=>t.req.title.startsWith('工具链检查 · ')).length===2,'duplicate workflow');
  await nav('resources'); await page.locator('[data-resource-tab="mcp"]').click();
  await page.locator('#mcp-label').fill('QA read only');await page.getByRole('button',{name:'签发受限令牌'}).click();
  await page.locator('#mcp-output:visible').waitFor();
  check((await page.locator('#mcp-expiry').innerText()).includes('tasks_read')&&!(await page.locator('#mcp-expiry').innerText()).includes('tasks_write'),'read-only scope default');
  await nav('inbox');check(!await page.locator('#mcp-secret').textContent(),'token leaked across sections');
  await nav('settings');await click('disconnect');await page.locator('#login-form:visible').waitFor();
  check(await page.locator('#workspace-rail').isHidden() && await page.locator('#workspace-bar').isHidden(),'workspace chrome leaked after logout');
  await page.reload();await page.locator('#login-form:visible').waitFor();
  await page.locator('#token').fill('invalid');await page.getByRole('button',{name:'连接并查看任务'}).click();await waitText('sync-error','认证失败');
  await page.locator('#token').fill('orch_dev_admin_token_change_me');await page.getByRole('button',{name:'连接并查看任务'}).click();
  await page.locator('#page-inbox:visible').waitFor();check(errors.length===0,errors.join('; '));
  await page.setViewportSize({width:1280,height:800});
  return 'PASS: approval -> queued, Escape/focus, failure -> stderr/exit 2 -> edited copy -> rejection, mobile, slow receipt, committed task/DAG 504, least privilege, logout/401/reconnect';
}
