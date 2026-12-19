export function renderForms({ h, ui, btn, link, field, select, line, stack, muted, title, section }) {
  const { Button, Panel, Textarea, Field, Checkbox } = ui;
  const area = (id, label, props) => h(Field, { label }, h(Textarea, { id, rows: 3, ...props }));
  const submit = text => h(Button, { type: 'submit', variant: 'primary' }, text);
  const stackForm = (id, ...children) => h('form', { id, className: 'n-stack' }, ...children);
  const disclosure = (summary, ...parts) => h('details', null, h('summary', null, summary), stack(...parts));
  const compose = section('compose', title('DISPATCH  /  02', '新建任务', '描述要做的事，由控制面选择设备。提交后直接跟踪这条任务。'),
    h(Panel, { className: 'form-panel' }, stackForm('task-form',
      h('div',{id:'pending-submission',className:'callout',hidden:true},
        h('p',{id:'pending-description',role:'status'}),
        line(btn('lookup-submission','核对原提交',{type:'button'}),btn('forget-submission','停止跟踪',{type:'button'}))),
      h('div', { id: 'clone-note', className: 'callout', hidden: true }),
      h('div', {id:'clone-parent',hidden:true},h(Checkbox,{id:'keep-parent',label:'关联原父任务（父任务取消时会一并取消此副本）'})),
      h('div', {id:'clone-deps',hidden:true},h(Checkbox,{id:'keep-deps',label:'等待原上游任务成功（上游已失败时副本会被跳过）'})),
      h('div', {id:'clone-retries',hidden:true},h(Checkbox,{id:'keep-retries',label:'沿用原重试设置（请先核对是否已执行过）'})),
      field('task-title','任务标题',{placeholder:'例如：检查构建环境',required:true}),
      select('task-kind','执行方式',[['build_test','运行命令'],['agent_codex','Codex'],['agent_claude','Claude Code'],['agent_gemini','Gemini CLI'],
        ['app_loom','Loom 应用操作'],['app_beaver','Beaver 应用操作']]),
      h('div', { id: 'command-fields', className: 'n-stack' }, field('task-cmd','可执行程序',{placeholder:'例如：cargo'}),
        area('task-args','参数（每行一个）',{placeholder:'参数中的空格原样保留，无需引号。'})),
      h('div', { id: 'agent-fields', className: 'n-stack', hidden:true },
        select('task-role-template','角色预设',[['','自由任务（默认）'],['reviewer','Reviewer · 只读代码审查'],['investigator','Investigator · 根因证据排查'],['implementer','Implementer · 精简实现与派单'],['verifier','Verifier · 独立构建测试验收']]),
        area('task-prompt','任务提示词',{rows:5}),
        select('task-session-mode','会话模式',[['headless_resume','无头多轮续接（默认，空闲零占用）'],['herdr_interactive','Herdr 驻留终端（试验 · Codex 只读）']]),
        h('p',{id:'resident-note',className:'callout',hidden:true},'须填写已启用的项目 ID。仅支持 Codex 只读审查和排查，逐任务审批，不自动重试。终端失联时请先核对原任务。')),
      h('div', { id: 'app-fields', hidden:true },field('task-action','应用操作',{placeholder:'例如：status'})),
      h(Checkbox, { id:'task-approval',label:'执行前需要人工审批' }),
      disclosure('目标项目与调度选项', field('task-proj','项目 ID',{placeholder:'留空使用临时工作区'}),
        select('task-affinity','调度策略',[['prefer_local','主工作机优先'],['pin_local_only','只在指定设备或主工作机运行'],['any_capable','任意匹配设备']]),
        select('task-pinned-node','指定设备',[['','自动选择']])),
      h('p', { id:'dispatch-note',className:'n-muted' }), line(submit('创建并跟踪任务'),link('#inbox','返回收件箱',{variant:'quiet'})))),
    h('div', {className:'form-panel sub-section'},disclosure('使用两步工具链检查模板',muted('独立工作流：先运行 rustc --version，成功后审批 cargo --version。仅使用上方的项目 ID，不提交上方单步任务。'),
      btn('dag','创建两步检查工作流'))));
  const secret = kind => h('div', {id:`${kind}-output`,className:'secret n-stack',hidden:true},
    h('strong',{id:`${kind}-expiry`}),h('code',{id:`${kind}-secret`}),
    line(btn('copy-secret','复制',{ 'data-value':kind }),btn('hide-secret','清除显示',{ 'data-value':kind })));
  const resources = section('resources',title('INFRASTRUCTURE  /  03','资源与接入','执行任务用设备，托管凭据用账号池；外部 AI 通过单独的 MCP 令牌接入。'),
    h('nav',{className:'resource-nav n-row','aria-label':'资源分类'},
      ...[['nodes','执行设备'],['accounts','账号池'],['mcp','外部 AI']].map(([id,label])=>link(`#resources/${id}`,label,{key:id,'data-resource-tab':id}))),
    h(Panel,{'data-resource':'nodes'},stack(
      h('div',{id:'looms-section',hidden:true},h('h2',null,'我的 Loom'),
        muted('账号绑定的 Loom 登记记录；不代表在线，也不会获得任务执行权限。'),h('div',{id:'looms-list'})),
      h('h2',null,'执行设备'),h('div',{id:'nodes-list'}),
      disclosure('接入一台电脑',muted('生成有效期 1 小时的一次性配对码，再在目标电脑运行下面的命令。配对后还需节点建立连接，才会显示在线。相同节点 ID 重新配对会替换旧凭据并影响在途任务。'),
        h('pre',{id:'pair-command'}),muted('跨电脑接入请使用目标电脑可访问的 HTTPS 地址；用 --projects-root 限定共享的项目目录。'),
        btn('pair','生成配对码'),secret('pair')))),
    h(Panel,{'data-resource':'accounts',hidden:true},stack(h('h2',null,'托管账号'),h('div',{id:'accounts-list'}),
      disclosure('添加或替换账号',stackForm('account-form',field('acc-id','账号 ID',{required:true}),
        select('acc-provider','提供方',[['google_drive','Google Drive'],['google','Google'],['cloudflare','Cloudflare'],['generic_o_auth','通用 OAuth']]),
        field('acc-secret','根密钥 / OAuth JSON',{required:true,type:'password',autoComplete:'off'}),
        muted('新账号允许所有租约范围，每日配额 1000。同 ID 仅替换同一提供方的凭据，保留范围、配额和冷却。托管成功不代表已通过供应商验证。'),line(submit('保存托管账号')))))),
    h(Panel,{'data-resource':'mcp',hidden:true},stack(h('h2',null,'外部 AI 授权'),
      muted('客户端向此地址发送 POST 请求，使用 Authorization: Bearer <签发的令牌>。不要分享管理员令牌。'),
      h('code',{id:'mcp-url'}),h('h3',null,'有效授权'),h('div',{id:'mcp-clients'}),
      h('h3',null,'授权新客户端'),muted('令牌仅在签发时显示。升级前的旧版令牌已失效，请为仍需接入的客户端重新授权。'),
      stackForm('mcp-form',field('mcp-label','客户端名称',{required:true,maxLength:128,placeholder:'例如：开发助手'}),
        select('mcp-ttl','有效期',[['3600','1 小时'],['86400','24 小时']]),
        h('fieldset',null,h('legend',null,'允许的操作'),...[
          ['tasks_read','查看任务和执行日志',true],['nodes_read','读取设备及工作区信息'],['accounts_read','读取账号池信息'],
          ['tasks_write','派发、创建工作流及取消任务'],['tasks_approve','批准或拒绝任务'],['accounts_lease','获取租约凭据、设置冷却或标记账号异常'],
        ].map(([value,label,checked])=>h(Checkbox,{key:value,name:'scope',value,label,defaultChecked:!!checked}))),
        line(submit('签发受限令牌'))),secret('mcp'))));
  return { compose,resources };
}
