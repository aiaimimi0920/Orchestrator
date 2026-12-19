# Orchestrator Worker 构建候选：交接边界

这是 `orchestrator-hub` 的**本机构建输入**，不是发布授权或 Git 提交。基线为 `7ffa1fc43f286dd507e04c6bc691cc8152e639b4`；在此基础上只选 `.sba/tests/candidate-source-build.mjs` 中明列的 **29 个工作树文件**。基线实际读取 33 个文件，总计 62 个，逐文件来源及原始字节 SHA-256 在每次运行的 `target/source-projection-*/inputs.json`。本次清单 SHA-256 为 `45b126902d66c33517b5b4aeb294f1b64bdfe987893ebfef5586c8401268a752`；输入改变即拒绝沿用。这个摘要既非 `sourceSha`，也不证明改动的作者归属。

**当前复核（2026-12-11）：** 改动部署验证前，`--inventory-only` 已因 11 个原有输入变化拒绝，未重签这份历史清单。当前工作树另行通过了本机锁定依赖的 release WASM 构建、Wrangler `--dry-run` 和回环 workerd 冒烟，但这些不是原稀疏候选的重建，也不是可供 SpringBok 发布的固定提交。正式域名公开健康接口仍返回旧 Hub 形状；未从 SpringBok 读到当前实例的认证回执。另需核对公开配置迁移契约：Git 基线声明使用 `hubDefaultId`，当前候选改为必填 `naccountClientId`；当前 SpringBok 普通同实例更新要求公开配置相同，域名迁移流程也不授权该非域名字段变更。若现网父实例沿用旧声明，必须先有受支持的配置迁移路径，不能用首发替代。

| 层 | 必需输入与理由 | 不随 Worker 打包 |
|---|---|---|
| SpringBok 执行器 | 基线 `springbok.mjs`、首次发布恢复和 staging 模块、npm 双清单；叠加 `deployer.mjs`、`deployment.json`、`manifest.json`、`worker-package.mjs` 和根 `wrangler.jsonc`。这些是构建/操作契约，不是浏览器可访问的资产 | 不带实例信息、任务回执、凭据或环境文件。离线预检不执行 deployer |
| JS 接收端 | `account/entry`、`workspace`、`session`、`identity`、`enrollment`、`catalog-sync`、`loom-registry` 七个 `.mjs`；`workspace` 与 `entry` 引用本次 Rust 构建生成的 `build/worker/shim.mjs` | `binding-audit.mjs` 不在当前入口引用链中；不复制旧 shim、WASM、签名夹具或 `.sba/tests` |
| WASM | `Cargo.toml`、`Cargo.lock`、Worker 与本地 engine/mcp/protocol/router/vault 源。账号工作区调用既有 Hub；当前 Worker 与共享库含 inbox、目录、MCP 等耦合改动，不能只复制 JS。Worker 以外的 workspace member 只用**基线** manifest 和 Cargo target 根使 workspace 可解析 | 不采用本地 CLI、daemon、node、drivers 的 WIP，不编译这些产品。此集合不保证全 workspace 测试可构建 |
| 浏览器资产 | 只选 `apps/web/dist/index.html`，这是当前 SBA 实际消费的预生成资产 | 不能整目录上传工作树。`apps/web/build.mjs`、`apps/web/src` 与指定 NeuroDesign checkout 属于**重建页面**的来源，发布者须另行核对生成物与源一致；本次未再生页面 |
| 预览隔离 | `.sba/preview-browser-vars.mjs` 是独立预览的应用侧辅助文件；只有未来受支持的 preview 调用方取得独立注册记录后才可使用。相关 `preview-browser-vars`、`preview-draft-preflight`、`preview-origin` 测试属于候选审查附件 | 当前正式 deployer 不调用该辅助文件；不要把它或任何本地 issuer、测试开关、浏览器会话、SQLite/R2 副本、`target/`、`node_modules/` 或兄弟仓内容塞进资产/Worker |

## 复跑

从本仓启动 **VS 2022 x64 Developer Command Prompt**（需 Windows SDK 的 x64 `LIB`）。仅使用已安装的 wasm target、`worker-build 0.7.5`、`wasm-bindgen 0.2.130` 和 `esbuild 0.27.3`；缺项先停，不自动安装。复用本仓 Cargo `target` 缓存，将源码投影及证据留在新的忽略目录，不编辑索引或重用旧 Worker 输出。

```text
node .sba/tests/candidate-source-build.mjs --inventory-only
node .sba/tests/candidate-source-build.mjs
```

完整命令在投影内执行 `worker-build --release --no-opt -- --locked --offline`，再从 `wrangler.jsonc` 的真实 JS 入口打包并检查 esbuild 输入全部来自投影（含新生成 WASM）。`exit 0` 证明这组输入可在本地构建；其余退出码不可作为通过。`inputs.json` 用于逐文件审查，`bundle-inputs.json` 用于核验模块图；`bundle/` 是本地链接检查产物，**不要交给平台直接发布**。未运行 Wrangler 发布、云 preview 或已有回执套件。

## 交给 dot 前

先按清单向各文件负责人确认可纳入的差异，尤其是混有 inbox/MCP/UI 的文件；不得依此自动暂存 29 个文件，也不要把稀疏构建投影当成完整 Git 仓库。实际候选须从完整基线取得独立、可读回的提交 SHA，校验版本、锁文件、页面来源和平台构建。正式更新还缺实际原实例/父回执、独立预览 client/issuer/回调与密钥绑定、在授权目标证明一致时点的 DO/R2/配置恢复与业务读回。保留 `ORCH_PREVIEW_MIGRATION_UNSUPPORTED` 和 `ORCH_UPDATE_RESTORE_UNSUPPORTED`；本次未发现可仅靠整理构建输入解决的官方恢复路径。
