import { renderForms } from './view-forms.mjs';

export function renderConsole(h, ui) {
  const { Button, ButtonLink, Icon, Panel, Input, Select, Field, Switch } = ui;
  const btn = (action, text, props = {}) => h(Button, { 'data-action': action, wrap: true, ...props }, text);
  const link = (href, text, props = {}) => h(ButtonLink, { href, wrap: true, ...props }, text);
  const options = pairs => pairs.map(([value, text]) => h('option', { value, key: value }, text));
  const field = (id, label, props) => h(Field, { label }, h(Input, { id, ...props }));
  const select = (id, label, pairs) => h(Field, { label }, h(Select, { id }, options(pairs)));
  const line = (...parts) => h('div', { className: 'n-row' }, ...parts);
  const stack = (...parts) => h('div', { className: 'n-stack' }, ...parts);
  const muted = text => h('p', { className: 'n-muted' }, text);
  const title = (text, action) => h('header', { className: 'section-head' }, h('h1', { tabIndex: -1 }, text), action || null);
  const section = (id, ...parts) => h('section', { id: `page-${id}`, 'data-page': id, hidden: id !== 'login' }, ...parts);
  const nav = (id, glyph, text) => link(`#${id}`, [h(Icon, { key: 'i', name: glyph }), text],
    { key: id, 'data-nav': id, variant: 'quiet' });
  const brandLogo = h('span', { className: 'brand-icon', 'aria-hidden': true },
    h('svg', { viewBox: '0 0 36 36', fill: 'none' },
      h('rect', { width: '36', height: '36', rx: '9', fill: '#10261a' }),
      h('rect', { x: '8', y: '8', width: '7', height: '20', rx: '2', fill: '#22c55e' }),
      h('rect', { x: '18', y: '8', width: '10', height: '8', rx: '2', fill: '#d9ff38' }),
      h('rect', { x: '18', y: '20', width: '10', height: '8', rx: '2', fill: '#22c55e' })));
  const { compose, resources } = renderForms({ h, ui, btn, link, field, select, line, stack, title, section });
  const metric = (id, label, tone) => btn('filter',
    h('span', { className: 'metric-body' }, h('span', { className: 'metric-caption' }, h('i', { className: `dot ${tone}` }), label),
      h('b', { id: `count-${id}` }, '—')),
    { 'data-value': id, className: 'metric', 'aria-label': `筛选${label}` });
  const inbox = section('inbox', title('任务收件箱', link('#compose', '＋ 新建任务', { variant: 'primary', compact: true })),
    h('div', { className: 'metrics' }, metric('input', '待回复', 'signal'), metric('approval', '待审批', 'signal'),
      metric('failed', '待核查失败', 'danger'), metric('active', '进行中', 'info')),
    h('div', { className: 'workbench', id: 'workbench' },
      h(Panel, { className: 'queue-pane' },
        h('div', { className: 'queue-tools' },
          h('div', { className: 'spread' },
            line(btn('filter', '待处理', { compact: true, 'data-value': 'attention' }),
              btn('filter', '全部任务', { compact: true, 'data-value': 'all' })),
            h('span', { id: 'list-title', className: 'queue-label' })),
          h(Input, { id: 'task-search', type: 'search', maxLength: 160, placeholder: '搜索标题、项目或任务 ID', 'aria-label': '搜索当前队列' })),
        h('div', { id: 'tasks-list', 'aria-label': '任务列表' }),
        h('footer', { id: 'pager', className: 'spread', hidden: true }, btn('prev', '上一页', { compact: true }),
          h('span', { id: 'page-number' }), btn('next', '下一页', { compact: true }))),
      h(Panel, { className: 'inspector', 'aria-label': '任务详情', id: 'inspector' },
        link('#inbox', '返回列表', { className: 'back-list', compact: true }),
        h('div', { id: 'detail-empty', className: 'placeholder' }, muted('选择任务查看详情')),
        h('div', { id: 'detail-body', hidden: true }, stack(
          h('div', { className: 'detail-head' }, h('span', { id: 'detail-status', className: 'pill' }), h('h2', { id: 'detail-title', tabIndex: -1 })),
          h('div', { id: 'detail-facts' }),
          h('div', { id: 'detail-relations', className: 'callout', hidden: true }),
          h('div', null, h('h3', null, '执行内容'), h('pre', { id: 'detail-command', className: 'spec' })),
          h('div', { id: 'detail-result', className: 'callout', hidden: true }),
          h('form', { id: 'reply-form', className: 'reply-box n-stack', hidden: true },
            h('p', { id: 'reply-warning', className: 'callout', role: 'status', hidden: true }),
            h(Field, { label: h('span', { id: 'reply-label' }, '回复并继续') },
              h(ui.Textarea, { id: 'reply-input', rows: 2, maxLength: 16000, 'aria-describedby': 'reply-warning', placeholder: '输入回复或补充指令…' })),
            line(h(Button, { id: 'reply-submit', type: 'submit', variant: 'primary' }, '发送并继续'),
              h(Button, { id: 'reply-reuse', type: 'button', hidden: true, wrap: true }, '已核对，沿用草稿'))),
          line(btn('approve', '批准调度', { variant: 'primary' }), btn('reject', '拒绝任务', { variant: 'danger' }),
            btn('terminal', '抓取实时画面'), btn('interrupt', '打断本轮'),
            btn('release', '关闭驻留终端', { variant: 'danger' }),
            btn('review', '标记已核查', { variant: 'positive' }), btn('reopen', '重新列入待处理'),
            btn('clone', '复制为新任务'), btn('cancel', '取消任务', { variant: 'danger' }), btn('next-task', '下一条待处理', { variant: 'quiet' })),
          h('div', { id: 'terminal-wrap', hidden: true },
            h('div', { className: 'spread' }, h('h3', null, '终端快照'), h('small', { id: 'terminal-time', className: 'n-muted' })),
            h('pre', { id: 'terminal-screen', tabIndex: 0, 'aria-label': '终端画面快照' })),
          h('details', { id: 'detail-routing' }, h('summary', null, '路由与元数据'), h('div', { id: 'detail-meta' })),
          h('div', null, h('div', { className: 'spread' }, h('h3', null, '执行日志'), h('small', { id: 'log-status', className: 'n-muted' })),
            h('pre', { id: 'events-log', tabIndex: 0, 'aria-label': '执行日志' }, '暂无日志输出')))))));
  const sampleRows = [
    ['审', 'unread', '生产边缘发布', '等待审批 · 核验构建产物与路由配置', '构建已完成，批准后下发执行节点。', '10:24'],
    ['续', '', 'Codex 回归排查', '等待回复 · 定位超时重试边界', '已定位根因，是否继续提交修复补丁？', '09:16'],
    ['完', '', '全量门禁验证', '已完成 · main-workstation', '230 项单元与集成测试全部通过。', '昨天'],
  ];
  const login = section('login',
    h('p', { id: 'auth-wait', className: 'auth-wait', role: 'status' }, '加载中…'),
    h('div', { id: 'naccount-landing', className: 'nm-home', hidden: true },
      h('header', null,
        h('span', null, brandLogo, 'Orchestrator'),
        h('a', { href: 'https://account.aiaimimi.com/', rel: 'noopener noreferrer' }, '账号中心 →')),
      h('div', { className: 'nm-intro' },
        h('form', { id: 'naccount-form', action: '/auth/login', method: 'post', className: 'auth naccount-signin' },
          h('h1', { tabIndex: -1 }, '多端节点，', h('br'), '统一编排。'),
          h('p', null, '连接工作机与 AI 代理，集中调度、审批与续接。'),
          h(Button, { type: 'submit', variant: 'primary', wrap: true }, '使用 NAccount 登录')),
        h('div', { className: 'nm-inbox', 'aria-label': '任务收件箱示例' },
          h('div', null, h('strong', null, '任务收件箱'), h('small', null, '示例')),
          ...sampleRows.map(([mark, flag, sender, subject, excerpt, time]) =>
            h('div', { key: mark },
              h('i', { className: flag || undefined }, mark),
              h('span', null, h('b', null, sender), h('strong', null, subject), h('small', null, excerpt)),
              h('time', null, time))))),
      h('footer', null,
        h('span', null, 'Orchestrator'),
        h('a', { href: 'https://account.aiaimimi.com/', rel: 'noopener noreferrer' }, '账号安全'))),
    h(Panel, { id: 'login-card', className: 'local-login', hidden: true },
      h('form', { id: 'login-form', className: 'n-stack' },
        h('div', { className: 'brand' }, brandLogo, h('b', null, 'Orchestrator')),
        h('h1', { tabIndex: -1 }, '连接控制面'),
        field('token', 'Admin Token', { type: 'password', required: true, autoComplete: 'off' }),
        h(Button, { type: 'submit', variant: 'primary' }, '连接并查看任务'))));
  const settings = section('settings', title('设置'),
    h(Panel, { className: 'form-panel' }, stack(select('theme-mode', '外观', [['dark', '深色'], ['light', '浅色']]),
      h(Switch, { id: 'require-send-approval', defaultChecked: false, label: '发送前审批' }),
      h(Switch, { id: 'auto-refresh', defaultChecked: true, label: '自动更新当前视图' }),
      h('div', { className: 'spread' }, h('span', { id: 'session-label' }), btn('disconnect', '退出当前工作区')))));
  return h('div', { className: 'shell', id: 'workspace-shell' },
    h('a', { className: 'skip', href: '#main-content' }, '跳到内容'),
    h('aside', { className: 'rail', id: 'workspace-rail', hidden: true },
      h('div', { className: 'brand' }, brandLogo, h('b', null, 'Orchestrator')),
      h('nav', { 'aria-label': '主导航' }, nav('inbox', 'list', '任务收件箱'), nav('compose', 'plus', '新建任务'), nav('resources', 'grid', '资源与接入'),
        nav('settings', 'more', '设置')),
      h('div', { className: 'rail-foot' }, h('i', { className: 'dot', id: 'session-dot' }), h('span', { id: 'connection-state' }, '未登录'))),
    h('main', { id: 'main-content', tabIndex: -1 },
      h('div', { className: 'utility spread', id: 'workspace-bar', hidden: true },
        h('span', { id: 'hub-label' }, 'Orchestrator 控制面'),
        line(h('span', { id: 'sync-time' }), btn('refresh', '刷新', { compact: true }))),
      h('div', { id: 'notice', role: 'status', hidden: true }),
      h('div', { id: 'sync-error', role: 'alert', hidden: true }),
      login, inbox, compose, resources, settings),
    h('dialog', { id: 'decision', 'aria-labelledby': 'decision-title' }, h('form', { id: 'decision-form', className: 'n-stack' },
      h('h2', { id: 'decision-title' }), h('p', { id: 'decision-prompt' }),
      h('div', { id: 'reason-wrap' }, field('decision-reason', '拒绝原因（可选）', { maxLength: 500 })),
      line(btn('dismiss', '返回', { autoFocus: true }), h(Button, { id: 'decision-apply', type: 'submit', variant: 'danger' }, '确认')))),
    ...[['remove-node', '移除设备'], ['remove-account', '移除账号'], ['cooldown', '冷却 2 分钟'], ['revoke-client', '撤销授权'],
      ['catalog-allow', '允许本代发布只读目录'], ['catalog-withdraw', '停用并移除快照']].map(([action, text]) =>
      h('template', { id: `action-${action}`, key: action }, btn(action, text, { compact: true }))));
}
