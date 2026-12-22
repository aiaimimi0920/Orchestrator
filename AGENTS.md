# Orchestrator Repository Instructions

适用于本仓库及所有子目录。

## 界面与前端规范（精简 UI / 禁止陈述性 UI）
- **禁止“陈述性 UI”**：参考 `Gateway` 零解释文案（zero-prose）与 `NeuroDesign`（`design-md/neuro/DESIGN.zh-CN.md`）规范。页面标题、控件标签、状态胶囊已能表达语义时，禁止附加解释页面用途的副标题、常驻说明段落、空状态长篇引导或重复标签；禁止使用装饰性英文眉题（如 `OPERATIONS / 01`、`QUEUE`、`INSPECTOR` 等全大写微标签）。
- **严格登录门禁**：参考 `NeuroMail` 独立登录页实现。未完成身份验证（`!connected()`）或会话探测中（`checking`）时，必须隐藏整个工作区外壳（`#workspace-shell`，含侧栏、主导航、顶部状态栏与各业务面板），仅渲染独立登录门禁视图（`#auth-gate`）；认证通过后才展示工作区。
- **最小必要提示**：仅在省略会造成不可逆风险、输入格式歧义或异常恢复受阻时，按需就近显示单句短提示（如驻留终端限制、未确认提交防重放提示、破坏性操作弹窗确认）。
- **单文件构建契约**：`apps/web/src/*` 修改后必须通过 `node apps/web/build.mjs C:/Users/Public/nas_home/NeuroDesign` 重新生成 `apps/web/dist/index.html`（内联精确 SHA-256 CSP 哈希，零外部 CDN 依赖），并通过 `node apps/web/build.mjs C:/Users/Public/nas_home/NeuroDesign --check` 与 `node --test apps/web/tests/*.test.mjs` 验证。

## 代码体量与验证纪律
- 生产 Rust 源码单文件保持 `< 500` 行，模块职责单一；所有文本文件使用 UTF-8 无 BOM。
- 涉及边缘 Worker / SBA 改动时，执行 `cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo clippy -p orch-cf-worker --target wasm32-unknown-unknown --locked -- -D warnings` 及 `node --test .sba/tests/*.test.mjs`。


## 本地开发提速（不改变门禁）

- 先定位 orch worker、daemon、node、CLI 或 web 的所有者与直连消费者；成批读取、修改、验证。常规独立 Rust 修改先在对应 `cargo test -p <package> --locked` / `cargo check -p <package> --locked` 范围迭代，复用现有缓存；无关模块不需重复构建。Web 源码改动必须保留前述单文件产物及 CSP 校验契约。
- 需要本地 Worker/节点手测时优先使用 README 的隔离预览与开发构建，不默认执行发行版打包。边缘 Worker / SBA 改动仍必须在收口完成上述所有 workspace Clippy、Wasm 和合同测试，未知影响扩大验证，绝不降低安全与生产边界。
