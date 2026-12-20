export function renderForms({ h, ui, btn, link, field, select, line, stack, title, section }) {
  const { Button, Panel, Textarea, Field, Checkbox } = ui;
  const area = (id, label, props) => h(Field, { label }, h(Textarea, { id, rows: 3, ...props }));
  const submit = text => h(Button, { type: 'submit', variant: 'primary' }, text);
  const stackForm = (id, ...children) => h('form', { id, className: 'n-stack' }, ...children);
  const disclosure = (summary, ...parts) => h('details', null, h('summary', null, summary), stack(...parts));
  const compose = section('compose', title('新建任务'),
    h(Panel, { className: 'form-panel' }, stackForm('task-form',
      h('div', { id: 'pending-submission', className: 'callout', hidden: true },
        h('p', { id: 'pending-description', role: 'status' }),
        line(btn('lookup-submission', '核对原提交', { type: 'button' }), btn('forget-submission', '停止跟踪', { type: 'button' }))),
      h('div', { id: 'clone-note', className: 'callout', hidden: true }),
      h('div', { id: 'clone-parent', hidden: true }, h(Checkbox, { id: 'keep-parent', label: '关联原父任务' })),
      h('div', { id: 'clone-deps', hidden: true }, h(Checkbox, { id: 'keep-deps', label: '继承上游依赖' })),
      h('div', { id: 'clone-retries', hidden: true }, h(Checkbox, { id: 'keep-retries', label: '沿用重试配置' })),
      field('task-title', '任务标题', { placeholder: '例如：检查构建环境', required: true }),
      select('task-kind', '执行方式', [['build_test', '运行命令'], ['agent_codex', 'Codex'], ['agent_claude', 'Claude Code'], ['agent_gemini', 'Gemini CLI'],
        ['app_easyemail', 'EasyEmail 邮件'], ['app_loom', 'Loom 应用操作'], ['app_beaver', 'Beaver 应用操作']]),
      h('div', { id: 'command-fields', className: 'n-stack' }, field('task-cmd', '可执行程序', { placeholder: '例如：cargo' }),
        area('task-args', '参数（每行一个）', { placeholder: '每行一项，原样传递' })),
      h('div', { id: 'agent-fields', className: 'n-stack', hidden: true },
        select('task-role-template', '角色预设', [['', '自由任务（默认）'], ['reviewer', 'Reviewer · 只读审查'], ['investigator', 'Investigator · 根因排查'], ['implementer', 'Implementer · 精简实现'], ['verifier', 'Verifier · 独立验收']]),
        area('task-prompt', '任务提示词', { rows: 5 }),
        select('task-session-mode', '会话模式', [['headless_resume', '无头多轮续接'], ['herdr_interactive', 'Herdr 驻留终端（Codex 只读）']]),
        h('p', { id: 'resident-note', className: 'callout', hidden: true }, '需填写已启用驻留终端的项目 ID（仅支持 Codex 只读审查与排查，逐任务审批）。')),
      h('div', { id: 'app-fields', className: 'n-stack', hidden: true },
        field('task-action', '应用操作', { placeholder: '例如：list_mailboxes / list_messages / send_email / status' }),
        area('task-app-params', '参数 JSON（可选）', { rows: 3, placeholder: '{"sourceKind":"normal_account","sourceId":"..."}' })),
      h(Checkbox, { id: 'task-approval', label: '执行前需人工审批' }),
      disclosure('目标项目与调度选项', field('task-proj', '项目 ID', { placeholder: '留空使用临时工作区' }),
        select('task-affinity', '调度策略', [['prefer_local', '主工作机优先'], ['pin_local_only', '仅指定设备或主工作机'], ['any_capable', '任意匹配设备']]),
        select('task-pinned-node', '指定设备', [['', '自动选择']])),
      h('p', { id: 'dispatch-note', className: 'n-muted', hidden: true }),
      line(submit('创建并跟踪任务'), link('#inbox', '返回收件箱', { variant: 'quiet' })))),
    h('div', { className: 'form-panel sub-section' }, disclosure('使用两步工具链检查模板',
      btn('dag', '创建两步检查工作流'))));
  const secret = kind => h('div', { id: `${kind}-output`, className: 'secret n-stack', hidden: true },
    h('strong', { id: `${kind}-expiry` }), h('code', { id: `${kind}-secret` }),
    line(btn('copy-secret', '复制', { 'data-value': kind }), btn('hide-secret', '清除显示', { 'data-value': kind })));
  const resources = section('resources', title('资源与接入'),
    h('nav', { className: 'resource-nav n-row', 'aria-label': '资源分类' },
      ...[['nodes', '执行设备'], ['accounts', '账号池'], ['mcp', '外部 AI']].map(([id, label]) => link(`#resources/${id}`, label, { key: id, 'data-resource-tab': id }))),
    h(Panel, { 'data-resource': 'nodes' }, stack(
      h('div', { id: 'connected-apps-section', hidden: true }, h('h2', null, '已关联应用'), h('div', { id: 'connected-apps-list' })),
      h('div', { id: 'looms-section', hidden: true }, h('h2', null, '我的 Loom'), h('div', { id: 'looms-list' })),
      h('h2', null, '执行设备'), h('div', { id: 'nodes-list' }),
      disclosure('接入设备',
        h('pre', { id: 'pair-command' }),
        line(btn('pair', '生成配对码')), secret('pair')))),
    h(Panel, { 'data-resource': 'accounts', hidden: true }, stack(h('h2', null, '托管账号'), h('div', { id: 'accounts-list' }),
      disclosure('添加或替换账号', stackForm('account-form', field('acc-id', '账号 ID', { required: true }),
        select('acc-provider', '提供方', [['google_drive', 'Google Drive'], ['google', 'Google'], ['cloudflare', 'Cloudflare'], ['generic_o_auth', '通用 OAuth']]),
        field('acc-secret', '根密钥 / OAuth JSON', { required: true, type: 'password', autoComplete: 'off' }),
        line(submit('保存托管账号')))))),
    h(Panel, { 'data-resource': 'mcp', hidden: true }, stack(
      h('div', { className: 'spread' }, h('h2', null, '外部 AI 授权'), h('code', { id: 'mcp-url' })),
      h('div', { id: 'mcp-clients' }),
      h('h3', null, '签发令牌'),
      stackForm('mcp-form', field('mcp-label', '客户端名称', { required: true, maxLength: 128, placeholder: '例如：开发助手' }),
        select('mcp-ttl', '有效期', [['3600', '1 小时'], ['86400', '24 小时']]),
        h('fieldset', null, h('legend', null, '允许的操作'), ...[
          ['tasks_read', '查看任务与日志', true], ['nodes_read', '读取设备与工作区'], ['accounts_read', '读取账号池'],
          ['tasks_write', '派发与取消任务'], ['tasks_approve', '批准或拒绝任务'], ['accounts_lease', '租用托管账号凭据'],
        ].map(([value, label, checked]) => h(Checkbox, { key: value, name: 'scope', value, label, defaultChecked: !!checked }))),
        line(submit('签发受限令牌'))), secret('mcp'))));
  return { compose, resources };
}
