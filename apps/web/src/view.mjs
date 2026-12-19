import { renderForms } from './view-forms.mjs';

export function renderConsole(h, ui) {
  const { Button, ButtonLink, Icon, Panel, Input, Select, Field, Switch } = ui;
  const icon = name => h(Icon, { name });
  const btn = (action, text, props = {}) => h(Button, { 'data-action': action, wrap: true, ...props }, text);
  const link = (href, text, props = {}) => h(ButtonLink, { href, wrap: true, ...props }, text);
  const options = pairs => pairs.map(([value, text]) => h('option', { value, key: value }, text));
  const field = (id, label, props) => h(Field, { label }, h(Input, { id, ...props }));
  const select = (id, label, pairs) => h(Field, { label }, h(Select, { id }, options(pairs)));
  const line = (...parts) => h('div', { className: 'n-row' }, ...parts);
  const stack = (...parts) => h('div', { className: 'n-stack' }, ...parts);
  const muted = text => h('p', { className: 'n-muted' }, text);
  const eyebrow = text => h('div', { className: 'eyebrow', 'aria-hidden': true }, text);
  const title = (kicker, text, desc, action) => h('header', { className: 'section-head' },
    h('div', null, eyebrow(kicker), h('h1', { tabIndex: -1 }, text), muted(desc)), action);
  const section = (id, ...parts) => h('section', { id: `page-${id}`, 'data-page': id, hidden: true }, ...parts);
  const nav = (id, glyph, text) => link(`#${id}`, [h(Icon, { key: 'i', name: glyph }), text],
    { key: id, 'data-nav': id, variant: 'quiet' });
  const { compose, resources } = renderForms({ h, ui, btn, link, options, field, select, line, stack, muted, title, section });
  const metric = (id, label, tone) => btn('filter',
    h('span', { className: 'metric-body' }, h('span', { className: 'metric-caption' }, h('i', { className: `dot ${tone}` }), label),
      h('b', { id: `count-${id}` }, '—')),
    { 'data-value': id, className: 'metric', 'aria-label': `筛选${label}` });
  const inbox = section('inbox', title('OPERATIONS  /  01', '任务收件箱', '先处理需要你决定的任务，再查看执行进展。',
    link('#compose', '＋ 新建任务')),
    h('div', { className: 'metrics' }, metric('input', '待回复', 'signal'), metric('approval', '待审批', 'signal'),
      metric('failed', '待核查失败', 'danger'), metric('active', '进行中', 'info')),
    h('div', { className: 'workbench', id: 'workbench' },
      h(Panel, { className: 'queue-pane' },
        h('div', { className: 'pane-head' }, eyebrow('QUEUE'), h('h2', { id: 'list-title' }, '待处理')),
        h('div', { className: 'queue-tools' }, line(btn('filter', '待处理', { compact: true, 'data-value': 'attention' }),
          btn('filter', '全部任务', { compact: true, 'data-value': 'all' })),
        h(Input, { id: 'task-search', type: 'search', maxLength: 160, placeholder: '搜索标题、项目或任务 ID', 'aria-label': '搜索当前队列' })),
        h('div', { id: 'tasks-list', 'aria-label': '任务列表' }),
        h('footer', { id: 'pager', className: 'spread', hidden: true }, btn('prev', '上一页', { compact: true }),
          h('span', { id: 'page-number' }), btn('next', '下一页', { compact: true }))),
      h(Panel, { className: 'inspector', 'aria-label': '任务详情', id: 'inspector' },
        h('div', { className: 'spread' }, eyebrow('INSPECTOR  /  任务详情'), link('#inbox', '返回列表', { className: 'back-list', compact: true })),
        h('div', { id: 'detail-empty', className: 'placeholder' }, icon('list'), h('h2', null, '任务详情'), muted('选择一条任务，查看执行内容、处理操作和日志。')),
        h('div', { id: 'detail-body', hidden: true }, stack(
          h('div', null, h('span', { id: 'detail-status', className: 'pill' }), h('h2', { id: 'detail-title', tabIndex: -1 })),
          h('div', { id: 'detail-facts' }),
          h('div', { id: 'detail-relations', className: 'callout', hidden: true }),
          h('div', null, h('h3', null, '执行内容'), h('pre', { id: 'detail-command', className: 'spec' })),
          h('div', { id: 'detail-result', className: 'callout' }),
          h('form', { id: 'reply-form', className: 'reply-box n-stack', hidden: true },
            h('p', { id: 'reply-warning', className:'callout', role:'status', hidden:true }),
            h(Field, { label: h('span', { id: 'reply-label' }, '回复并继续') },
              h(ui.Textarea, { id: 'reply-input', rows: 2, maxLength: 16000, 'aria-describedby':'reply-warning', placeholder: '输入回复或追问指令…' })),
            line(h(Button, { id: 'reply-submit', type: 'submit', variant: 'primary' }, '发送并继续'),
              h(Button, {id:'reply-reuse', type:'button', hidden:true, wrap:true}, '已核对，沿用草稿'))),
          line(btn('approve', '批准调度', { variant: 'primary' }), btn('reject', '拒绝任务', { variant: 'danger' }),
            btn('terminal', '抓取实时画面'), btn('interrupt', '打断本轮'),
            btn('release', '关闭驻留终端', {variant:'danger'}),
            btn('review', '标记已核查', {variant:'positive'}), btn('reopen','重新列入待处理'),
            btn('clone', '复制为新任务'), btn('cancel', '取消任务', { variant: 'danger' }), btn('next-task','下一条待处理',{variant:'quiet'})),
          h('div', { id: 'terminal-wrap', hidden: true },
            h('div', { className: 'spread' }, h('h3', null, '终端画面快照（按需拉取）'), h('small', { id: 'terminal-time', className: 'n-muted' })),
            h('pre', { id: 'terminal-screen', tabIndex: 0, 'aria-label': '终端画面快照' })),
          h('details', { id: 'detail-routing' }, h('summary', null, '路由、依赖与权限'), h('div', { id: 'detail-meta' })),
          h('div', null, h('div', { className: 'spread' }, h('h3', null, '执行日志'), h('small', { id: 'log-status', className: 'n-muted' })),
            h('pre', { id: 'events-log', tabIndex: 0, 'aria-label': '执行日志' }, '暂无日志输出')))))));
  const login = section('login', title('WORKSPACE', '进入工作区', '在这里查看任务，处理待审批和失败。'),
    h(Panel, { className: 'form-panel' }, h('p',{id:'auth-wait',role:'status'},'正在确认登录方式…'),
      h('form',{id:'naccount-form',action:'/auth/login',method:'post',className:'n-stack',hidden:true},
        h('h2',null,'个人工作区'),muted('使用 NAccount 登录。任务、执行设备和托管凭据只属于你的账号。'),
        line(h(Button,{type:'submit',variant:'primary'},'使用 NAccount 登录'))),
      h('form', { id: 'login-form', className: 'n-stack',hidden:true },
      field('token', 'Admin Token', { type: 'password', required: true, autoComplete: 'off' }),
      muted('仅在当前浏览器标签页保存。外部 AI 的 MCP Token 不能用于登录管理台。'),
      line(h(Button, { type: 'submit', variant: 'primary' }, '连接并查看任务')))));
  const settings = section('settings', title('PREFERENCES', '控制台设置', '外观只影响当前浏览器；断开不会停止正在执行的任务。'),
    h(Panel, { className: 'form-panel' }, stack(select('theme-mode', '外观', [['dark','深色'],['light','浅色']]),
      h(Switch, { id: 'auto-refresh', defaultChecked: true, label: '自动更新当前视图' }),
      h('div', { className: 'spread' }, h('span', { id: 'session-label' }), btn('disconnect', '退出当前工作区')))));
  return h('div', { className: 'shell' },
    h('a', { className: 'skip', href: '#main-content' }, '跳到内容'),
    h('aside', { className: 'rail' },
      h('div', { className: 'brand' }, h('span', { className: 'brand-mark', 'aria-hidden': true }, '◧'), h('b', null, 'Orchestrator')),
      eyebrow('WORKSPACE'),
      h('nav', { 'aria-label': '主导航' }, nav('inbox','list','任务收件箱'), nav('compose','plus','新建任务'), nav('resources','grid','资源与接入'),
        nav('settings','more','设置')),
      h('div', { className: 'rail-foot' }, h('i', { className: 'dot', id: 'session-dot' }), h('span', { id: 'connection-state' }, '未连接'))),
    h('main', { id: 'main-content', tabIndex: -1 }, h('div', { className: 'utility spread' },
      h('span', { id: 'hub-label' }, 'Orchestrator 控制面'), line(h('span', { id: 'sync-time' }), btn('refresh', '刷新', { compact: true }))),
      h('div', { id: 'notice', role: 'status', hidden: true }), h('div', { id: 'sync-error', role: 'alert', hidden: true }),
      login, inbox, compose, resources, settings),
    h('dialog', { id: 'decision', 'aria-labelledby': 'decision-title' }, h('form', { id: 'decision-form', className: 'n-stack' },
      eyebrow('CONFIRM ACTION'), h('h2', { id: 'decision-title' }), h('p', { id: 'decision-prompt' }),
      h('div', { id: 'reason-wrap' }, field('decision-reason', '拒绝原因（可选）', { maxLength: 500 })),
      line(btn('dismiss', '返回', { autoFocus: true }), h(Button, { id: 'decision-apply', type: 'submit', variant: 'danger' }, '确认')))),
    ...[['remove-node','移除设备'],['remove-account','移除账号'],['cooldown','冷却 2 分钟'],['revoke-client','撤销授权'],
      ['catalog-allow','允许本代发布只读目录'],['catalog-withdraw','停用并移除快照']].map(([action,text]) =>
      h('template', { id: `action-${action}`, key: action }, btn(action,text,{compact:true}))));
}
