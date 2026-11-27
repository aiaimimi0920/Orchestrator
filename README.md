# Orchestrator

**全栈 Rust 分布式开发资源、多 Agent 与跨平台账号编排中枢（Pure Task & Resource Router）。**

Orchestrator 定位于纯粹的控制面与路由器：自身不执行重编译或代码生成，而是将接入的多台电脑（如 Windows 台式机、笔记本、Linux 主机）、异构编码 Agent（`Codex`、`Claude Code`、`Gemini CLI`）、本机受控应用（`Loom`、`Beaver` 及任意声明式应用）与跨平台资源账号池（`Google`、`Google Drive`、`Cloudflare`）整合在统一的 API 与 **MCP Server** 之下。

---

## 核心特性

1. **一码三态 + Cloudflare 边缘首选部署**
   - **Cloudflare Edge (`apps/orch-cf-worker`)**：基于 `workers-rs` + **SQLite Durable Objects** + **WebSocket Hibernation API**，各台电脑主动发起出站 WSS 长连接接入，免公网 IP，空闲零计算计费。
   - **客户端本地模式 (`orch-daemon --edition local`)**：单机回环启动 API + 内嵌控制台 + `/mcp`。
   - **纯服务端无头模式 (`orch-daemon --edition api`)**：最小化无 UI 后端，仅提供 `/v1/*` 与 `/mcp`。
   - **服务端 + Web UI 模式 (`orch-daemon --edition web`)**：内置可视化管理控制台 `/ui/`。
2. **Ray 式软亲和度调度 + 网络感知双通道同步**
   - **本机优先闭环（`LocalClosedLoop`）**：默认锁定持有项目主工作树的电脑本机完成代码、资源与编译，零网络搬运损耗。
   - **局域网兜底（`LanGitWorktree`）**：同一局域网且主节点显式声明了对端可访问的 Git 源时，使用独立任务分支检出已提交的代码。本地目录不会自动广播为 Git 源。
   - **快照兜底（`WanSnapshot`）**：在线源每次实际派发使用独立的 `orch-staging/` 对象；目标只等待这一次上传，不会因上一份快照仍可读而误执行。没有在线源时，仍可使用 CLI 预置的项目 `latest.bundle.json`。Google Drive 尚未实现工作区传输，派发会明确失败。
3. **Cloudflare 信封加密金库与短期 Token 签发（`orch-vault`）**
   - 根凭证经 `AES-256-GCM`（KEK/DEK 分层信封加密）集中托管于控制面，仅向任务下发短期受限 OAuth Access Token、HMAC 租约令牌或 AWS SigV4 R2 预签名 URL。
4. **对外标准 MCP Server 与最小权限分享令牌（`orch-mcp`）**
   - 支持远程 `POST /mcp` 与本地 `orch-cli mcp-stdio` 桥接。任务查询和操作回执保留租约元数据，不返回 `credential_value`；获取凭据须通过授权的租约签发工具。
5. **DAG 依赖流水线、人工审批门禁与可靠执行保障**
   - 支持一次性提交多步骤无环图工作流（`POST /v1/workflows` / MCP `workflows_submit_dag`），上游成功后自动解锁下游跨机步骤，上游失败自动级联跳过。
   - 支持高风险步骤人工审批门禁（`requires_approval` / `tasks_approve`）、失败自动换节点重试（`max_retries`）、节点断线恢复、远程子进程超时与 `CancelTask` 实时强杀。
   - 同一节点 ID 由最近一次成功认证的连接持有。替换连接会回收旧连接的在途任务；旧帧和迟到的关闭事件不能改新任务。重试不保证外部副作用只发生一次，带写入副作用的任务应自行保证幂等。
   - 内置工作区快照打包与安全解包器（自动过滤 `target/`、`node_modules/`、`.git/` 等缓存并校验每文件 SHA-256 与路径穿越边界），以及账号池 `429` 冷却自动切换（`accounts_report_cooldown`）与配额周期自动重置。

---

## 目录结构

```text
Orchestrator/
├── crates/
│   ├── orch-protocol/    # 跨 native 与 wasm32 共享通信契约
│   ├── orch-router/      # 零堆分配软亲和评分器、RFC1918 校验与 DAG 拓扑排序
│   ├── orch-vault/       # AES-256-GCM 信封加密、配额冷却池、R2 SigV4 与原生快照票据
│   ├── orch-mcp/         # 标准 MCP JSON-RPC 2.0 服务端引擎（按权限动态裁剪工具表）
│   ├── orch-engine/      # 跨 Native / Cloudflare DO 零重复共享的统一编排状态机内核
│   └── orch-drivers/     # Codex / Claude Code / Gemini CLI、Loom / Beaver 与增量快照驱动
├── apps/
│   ├── orch-cf-worker/   # Cloudflare Workers + SQLite DO + R2 直传边缘控制面
│   ├── orch-daemon/      # 本地 / 自建三态守护进程 (4路并发 WAL 只读池 + SSE 流)
│   ├── orch-node/        # 轻量单文件工作机守护进程 (凭据持久化 + 微批日志 + 自动重连)
│   ├── orch-cli/         # 运维 CLI、快照推拉与 `mcp-stdio` 桥接器
│   └── web/              # 防注入 Web 控制台静态资源 (Cloudflare Assets & 内嵌双用)
├── docs/ARCHITECTURE.md  # 架构与协议规范
├── .sba/                 # SpringBok SBA v3/v2 自助部署接入层
│   ├── manifest.json     # SBA 执行合同 (schemaVersion 3)
│   ├── deployment.json   # Cloudflare Workers + R2 自助部署声明 (schemaVersion 2)
│   ├── springbok.mjs     # 统一执行入口 (-RequestPath / -ResultPath)
│   ├── deployer.mjs      # SBA 动作调度与恢复能力检查
│   └── tests/sba.test.mjs# 对接 SpringBok 源码校验器的离线合同与全生命周期测试
└── wrangler.jsonc        # Cloudflare Workers / DO / R2 配置
```

---

## 通过 SpringBok 部署（SBA 接入说明）

仓库已包含符合 **SpringBok manifest v3 + deployment v2** 规范的 `.sba/` 接入目录（应用 ID：`orchestrator-hub`，运行时：`ubuntu-24.04` / Node 22）：

- **可执行动作**：`deploy`（首次部署）、`verify`、`destroy-preview`。`complete-unpublished-hub` 是受限的 `repair`：仅接受已核验的首发失败回执，核对原桶创建时间、空对象清单和 Worker 不存在后，才允许向同一目标首次发布。它不能覆盖现有 Worker，也不是通用重试。其余 `repair`、`update`、`preview` 仍会拒绝执行；不要用首次部署替代升级。
- **声明资源与写入目标**：
  - 单 Cloudflare 运行账号（秘密名：`ORCH_CLOUDFLARE_API_TOKEN`）
  - 平台预创建实例专用 R2 桶：`orch-{instance}-snapshots`（工作区中转，不是业务数据库备份）。首次发布前，SBA 在新桶上初始化并读回 **`orch-staging/` 前缀、1 天后过期**的规则，保留默认分段上传清理；遇到不兼容的自定义规则则停止，不覆盖它们。外部 R2 桶仍需由桶的所有者配置。`snapshots/` 下的离线快照不应被此规则删除。
  - Worker 目标：`orch-{instance}-hub`（含 SQLite Durable Object `HubCoordinatorDo` 与内嵌静态控制台）及 HTTPS 访问域名目标
  - 业务秘密集合（`applicationSecrets`，存入 SpringBok 加密保险库）：`ORCH_ADMIN_TOKEN`、`ORCH_MASTER_SECRET`

首发时，先在 SpringBok 选定可读仓库及**固定提交**，选择已验证的 Cloudflare 连接和与该仓库、`orchestrator-hub` 精确绑定的应用密钥组；在计划里核对实例名、账号、Worker、桶和访问域名后再确认。不要把业务密钥填入公开配置。SBA 校验账号实际 `workers.dev` 子域，构建和打包期间不向依赖安装器传递秘密；使用锁定的 Wrangler 将两个 Worker secrets 与代码一同发布。若回执为 `deployed-unverified` 或 `unknown`，应按原任务核对已经产生的资源和版本，不要再提交一次首发。

### 本地离线合同与生命周期验证

```powershell
# 1. 使用 SpringBok 官方离线检查脚本校验 .sba 清单与部署声明
node ..\SpringBok\pages\check-example.mjs C:\Users\Public\Project\Orchestrator

# 2. 使用模拟驱动检查 6 个动作的结果合同与输出
node --test .sba\tests\sba.test.mjs .sba\tests\first-publish.test.mjs

# 3. Windows：本地首发包冒烟。需已安装 wasm32-unknown-unknown；只用回环 workerd 和临时数据。
# 在项目根执行；首次安装固定版本工具或缓存依赖时需要联网。
cargo install --locked --version 0.7.5 --bin worker-build --root ./target/sba-tools --target-dir ./target worker-build
Push-Location apps/orch-cf-worker
try { & ../../target/sba-tools/bin/worker-build.exe --release --no-opt -- --locked } finally { Pop-Location }
Push-Location .sba
try { npm ci --ignore-scripts --no-audit --no-fund } finally { Pop-Location }
node .sba/tests/worker-smoke.mjs
```

> **验收边界说明**：本地校验与合成测试通过仅证明协议契约、入口原子写入与动作状态机符合规范，不等于已完成 GitHub 固定提交推送、SpringBok 线上计划确认或真实 Cloudflare 账号发布验收。

---

## 快速验证与启动

### 1. 运行全量单元测试、三机端到端联调测试与 Cloudflare Wasm 编译检查

```powershell
cargo test
cargo check -p orch-cf-worker --target wasm32-unknown-unknown
```

### 2. 本地或服务器启动控制面（`orch-daemon`）

```powershell
$env:ORCH_ADMIN_TOKEN = "<your-strong-admin-token>"
$env:ORCH_MASTER_SECRET = "<your-high-entropy-vault-kek>"
cargo run -p orch-daemon -- --edition web --bind 127.0.0.1:4890
```

浏览器打开 `http://127.0.0.1:4890/ui/` 即可查看设备状态、托管账号与任务流。

### 3. 生成配对码并接入三台电脑（`orch-node`）

```powershell
# 在控制面生成一次性配对码
cargo run -p orch-cli -- pair-create windows-desktop

# 在目标电脑上完成配对并保持出站长连接
cargo run -p orch-node -- --hub http://127.0.0.1:4890 --pair-code <orch_pair_...>
```

若要启用 LAN Git，在持有主工作区的节点启动参数中添加 `--lan-git-source "AppA=ssh://git@build-host/repos/AppA.git"`（可重复）。`AppA` 必须是 `--projects-root` 下已发现的项目；地址由**执行节点**访问，使用该节点的 Git 凭据，不要在地址中嵌入密码或令牌。未配置时会走快照；已明确配置但检出失败时，任务报错，不在空目录运行。

### 4. 让外部 AI 通过 MCP 接入

- **HTTP MCP**：直接配置 `POST http://127.0.0.1:4890/mcp`（或 Cloudflare Worker 域名 `/mcp`）并附带 `Authorization: Bearer <ORCH_ADMIN_TOKEN>`。
- **Stdio MCP**：配置启动命令 `orch-cli mcp-stdio`（读取环境变量 `ORCH_HUB_URL` 与 `ORCH_ADMIN_TOKEN`）。
