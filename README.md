# Orchestrator

[Forge 计算单元接入、调度策略与联合验收](docs/FORGE_COMPUTE.md)

**全栈 Rust 分布式开发资源、多 Agent 与跨平台账号编排中枢（Pure Task & Resource Router）。**

Orchestrator 定位于纯粹的控制面与路由器：自身不执行重编译或代码生成，而是将接入的多台电脑（如 Windows 台式机、笔记本、Linux 主机）、异构编码 Agent（`Codex`、`Claude Code`、`Gemini CLI`）、本机受控应用（`Loom`、`Beaver` 及任意声明式应用）与跨平台资源账号池（`Google`、`Google Drive`、`Cloudflare`）整合在统一的 API 与 **MCP Server** 之下。

---

商用状态、已验证范围和仍需验收的风险见[商用准入清单](docs/COMMERCIAL_READINESS.md)。本地测试通过不等于已获准升级现有实例。

[云端计算单元与人工交接](docs/CLOUD_BUILDS.md)：支持 `orch-node` 主动回连公网工作区、按设备审批执行命令。人工交接配置与直连设备分别管理；三家环境此前的离线 Rust 探针与 ZIP 回收不代表已建立公网直连。

[Loom 本机和 Otter 计算单元](docs/LOOM_COMPUTE.md)：Loom 统一下载和验签，可批量启用获准的 Windows x86_64 Otter。目标机独立验签并运行执行器，通过 Loom 完成定向审批编译、产物回传和可选 Herdr 会话。

[自动跨机验收](docs/LOOM_COMPUTE.md#自动跨机验收首选)：从源码重建测试程序，用 [Invoke-OtterNativeUi.ps1](.sba/tests/Invoke-OtterNativeUi.ps1) 验证授权恢复、一次真实编译和撤权后重启。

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
   - 根凭证经 `AES-256-GCM`（KEK/DEK 分层信封加密）集中托管。任务可用 HMAC 内部租约或 AWS SigV4 R2 预签名 URL。Google OAuth JSON 的实际刷新仅在管理员 HTTP 租约接口实现；同步任务和 MCP 不会用内部令牌冒充 Google 访问令牌。详见[租约契约](docs/ARCHITECTURE.md#五账号租约与回执)。
4. **对外标准 MCP Server 与最小权限分享令牌（`orch-mcp`）**
   - 支持个人工作区远程 MCP 与本地 `orch-cli mcp-stdio` 桥接。无 `tasks_read` 时任务变更回执只给 ID 和状态，有读权限也不返回租约值。派发 Agent 或续轮需要 `nodes_read`、`tasks_read`、`tasks_write`；显式申请托管租约另需 `accounts_lease`，包括 DAG 任一步和续轮。执行命令等同授予节点进程权限，仅对可信操作者开放。
5. **DAG 依赖流水线、人工审批门禁与可靠执行保障**
   - 提交工作流时先完整保存 1–64 步及依赖边，再按可用槽位派发。上游成功后自动解锁下游跨机步骤，上游失败自动级联跳过。[工作流契约](docs/ARCHITECTURE.md#dag)包含展开后的大小限制。
   - 管理员与工作区所有者可用 `POST /v1/task-submissions`、`POST /v1/workflow-submissions` 带随机编号创建，超时后在同一入口用 `lookup` 核对。CLI 默认带编号；MCP 使用 `tasks_submit`、`workflows_submit`。旧 `POST /v1/tasks`、`POST /v1/workflows`、`tasks_dispatch` 和 `workflows_submit_dag` 不对重复请求去重。创建去重不保证外部操作只执行一次。
   - 支持人工审批（`requires_approval` / `tasks_approve`）、失败重试（`max_retries`，最多 5 次）、掉线恢复、超时与取消。取消回执不保证远端进程已退出。
   - 新版 Web 普通新任务和 CLI `dispatch-cmd`、`spawn` 默认不重试。设置 `retry_on_disconnect:false` 可在掉线、换连接或重启后将结果未知的在途任务标记失败，保留人工核对机会；省略此字段兼容旧契约，按重试上限处理。即使关闭断联重试，节点报告失败（含超时）仍可重试。**非幂等任务应设 `max_retries:0`**，核对外部结果后再决定是否重投。
   - 内置工作区快照打包与安全解包器（自动过滤 `target/`、`node_modules/`、`.git/` 等缓存并校验每文件 SHA-256 与路径穿越边界），以及账号池 `429` 冷却自动切换（`accounts_report_cooldown`）与配额周期自动重置。
6. **混合多轮会话、收件箱实时求助、父子任务派发与手机 PWA（按需上传终端快照）**
   - **多轮会话**：默认无头模式，提取会话 ID 后可在原节点与保留工作区续接。[Herdr 驻留适配器](docs/HERDR_RESIDENT.md) 需 Windows 节点显式配置，目前仅支持逐任务审批的本机只读 Codex；按回合关联私有回执，不按终端名称接管。真实桌面与模型尚未验收，不用于生产。
   - **求助与回合打断**：Agent 用 `orch-cli ask "<问题>"` 或 MCP `tasks_request_input` 保存问题后，须正常结束当前轮，不能在原进程里等待回复。也可输出 `[ORCH_AWAITING_INPUT]` 后结束本轮。节点确认收尾后，任务才释放槽位并进入「待回复」；失败、断线或取消不会伪装成暂停。支持 `POST /v1/tasks/:id/interrupt` 打断当前轮，以及 `POST /v1/tasks/:id/terminal` 按需请求终端画面。
   - **跨设备子任务派发**：下发 Agent 任务时自动通过 WebSocket 注入不落盘的短期子任务 MCP 令牌，支持 `orch-cli spawn` / `orch-cli wait` / `orch-cli children` 跨电脑派生和等待子任务。
   - **单文件手机口袋收件箱（PWA）**：`apps/web/dist/index.html` 内嵌 Web App Manifest 与安全区适配，手机添加到主屏幕即可直接批任务、看画面、回消息。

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

## Web 控制台

**云端先用 NAccount 登录，再进入个人工作区**。设备、任务与审批、托管凭据、MCP 授权和快照按账号隔离。单机 Native 保留独立 Admin Token。正式客户端登记、本地双账号体验、旧数据与升级边界见 [NAccount 接入](docs/NACCOUNT.md)。

首页是**任务收件箱**。默认合并待回复、待审批与尚未核查的失败，按状态在数据库中查询再分页，不局限于最近创建的任务。点击数量可筛选，搜索当前队列的标题、项目或 ID；「全部任务」保留历史。桌面并排看列表与任务详情，窄屏点入详情再返回。

- **新建单个任务或两步工作流**：超时或回执异常时先点「核对原提交」，只查不派发。草稿未改时再次创建会沿用同一编号；未被受理的原请求可能在这次重提时执行。编辑过或刷新过页面须先核对。当前标签页只保存未确认的编号、类型和工作区，不保存任务内容；禁用存储、关闭标签页或退出后要人工查历史。「停止跟踪」不会取消原任务。
- **审批**：先看真实执行内容、目标、依赖和租约要求，再批准调度或填写拒绝原因。批准不是执行成功。
- **回复和任务操作**：收件箱、`orch-cli turn-action` / `release` / `review` 与 MCP `tasks_turn_action` 按当前看到的轮次、重试号、状态、设备、会话和问题提交。另一页已更新时，过期请求返回 `409`，不自动重试。旧草稿留在当前任务页，请核对新问题后再选择沿用；切换任务、刷新整个页面或退出会清空。旧版 Hub 不支持条件操作，需先升级，不能降级到无条件接口。
- **驻留终端**：成功后如不再追问，可从详情确认「关闭驻留终端」。一经登记便不能撤销或继续，任务成功结果不变；只有节点确认原宿主退出后才显示退出，未确认时请按[驻留运维说明](docs/HERDR_RESIDENT.md)核对。
- **失败**：查看摘要、退出码和日志；「标记已核查」只从待办移除，不改执行结果，可在历史中重新打开。「复制为新任务」保留原请求的约束和审批设置，必须再次提交，不修改或重跑原任务。
- **资源与接入**：设备配对、账号池、外部 AI 分页管理。MCP 默认只勾选任务只读；离开签发页会清除显示的令牌。「设置」管理深浅主题、自动更新和断开连接；默认 Neuro 深色。

Native 和 Cloudflare 都直接消费 `apps/web/dist/index.html`，部署无需安装 React，也不依赖 CDN。修改界面时编辑 `apps/web/src/`，不要手改产物。重建需要已检出的 `aiaimimi0920/NeuroDesign`（版本固定在 `apps/web/build.mjs` 的 `ref`），在该检出中按其说明安装锁定依赖并运行 `node scripts/build.mjs --library --theme neuro`。然后在本仓库执行：

```powershell
node apps/web/build.mjs <NeuroDesign目录>
node --test apps/web/tests/*.test.mjs
node apps/web/build.mjs <NeuroDesign目录> --check
```

需要带数据的手测版时，在完成下文的本地 Worker 打包、安装 `.sba` 锁定依赖后，执行 `cargo build -p orch-node --bin orch-node --locked`，再执行 `node .sba/tests/local-inbox-preview.mjs 4892`。每次创建独立临时数据，只监听回环；等 `READY` 后打开 `http://127.0.0.1:4892/`。示例失败记录和退出码来自临时节点实际执行；准备好后节点会停止，不会让浏览器继续在本机运行命令。原控制台和生产数据不参与。

## 通过 SpringBok 部署（SBA 接入说明）

仓库已包含符合 **SpringBok manifest v3 + deployment v2** 规范的 `.sba/` 接入目录（应用 ID：`orchestrator-hub`，运行时：`ubuntu-24.04` / Node 22）：

- **可执行动作**：`deploy`（首次部署）、`update`（同实例保全升级：发布前核验既有 Worker 绑定并快照非暂存 R2 对象清单与内容，发布保留 `HubCoordinatorDo` 的增量 DO 迁移 `v2-naccount` 后复核对象及绑定无损）、`verify`、`destroy-preview`。`complete-unpublished-hub` 是受限的 `repair`：仅接受已核验的首发失败回执，核对原桶创建时间、空对象清单和 Worker 不存在后，才允许向同一目标首次发布。它不能覆盖现有 Worker，也不是通用重试。其余 `repair` 与 `preview` 仍会拒绝执行。
- **声明资源与写入目标**：
  - 单 Cloudflare 运行账号（秘密名：`ORCH_CLOUDFLARE_API_TOKEN`）
  - 平台预创建实例专用 R2 桶：`orch-{instance}-snapshots`（工作区中转，不是业务数据库备份）。首次发布前，SBA 在新桶上初始化并读回 **`orch-staging/` 前缀、1 天后过期**的规则，保留默认分段上传清理；遇到不兼容的自定义规则则停止，不覆盖它们。外部 R2 桶仍需由桶的所有者配置。`snapshots/` 下的离线快照不应被此规则删除。
  - Worker 目标：`orch-{instance}-hub`（含账号工作区 `AccountHub`、会话 `BrowserGrant` 及保留的旧 `HubCoordinatorDo`）及 HTTPS 访问域名目标
  - 云端业务秘密（`applicationSecrets`）：与现网密钥档案对齐声明 `ORCH_MASTER_SECRET` 与兼容项 `ORCH_ADMIN_TOKEN`，部署器仅向边缘 Worker 注入 `ORCH_MASTER_SECRET`，绝不绑定或暴露 `ORCH_ADMIN_TOKEN`。Worker 默认绑定已在 NAccount 声明的公开客户端 `orchestrator-hub-spa`，不能用部署凭据或单机管理员令牌替代。

首发时，先在 SpringBok 选定可读仓库及**固定提交**，选择已验证的 Cloudflare 连接和与该仓库、`orchestrator-hub` 精确绑定的应用密钥组；在计划里核对实例名、账号、Worker、桶和访问域名后再确认。不要把业务密钥填入公开配置。SBA 校验账号实际 `workers.dev` 子域，构建和打包期间不向依赖安装器传递秘密。若回执为 `deployed-unverified` 或 `unknown`，应按原任务核对已经产生的资源和版本，不要再提交一次首发。

发布后检查和 `verify` 都核对 `workers.dev` 入口与配置中的正式浏览器域名。两者的 `/v1/health` 必须返回同一预期 `releaseId`：Wrangler 构建时嵌入应用、版本、源码 SHA、别名、SPA client ID 和桶名的摘要，不是运行时可改变量。未标记旧包不能通过新版验证。别名上的收件箱必须拒绝在错误域名打开（`421`）；正式域名必须报告 NAccount 已配置、匿名无会话，并拒绝匿名访问收件箱（`401`）。这不替代自定义域名归属、构建签名、固定部署回执或真实账号登录。

预览清理仅接受 SpringBok 生成的 `test-<12 位小写十六进制>` 环境与该实例的三项精确资源清单。必须先确认 Worker 已移除或不存在，再处理它的专用桶；不确定结果留待核对，不自动重试。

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

### 1. 运行单元测试、本机模拟三节点集成测试与 Cloudflare Wasm 编译检查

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

所有模式都要显式设置两个不同的高熵秘密（管理员令牌至少 16 个可见 ASCII 字符，主密钥至少 16 字节）。不要使用示例字面量或旧开发默认值。只有收到 `orch_daemon_listening` 才表示初始化成功；用 `--bind 127.0.0.1:0` 时以回执地址为准。浏览器打开 `http://127.0.0.1:4890/ui/`，输入当前 Hub 的管理员令牌。非回环部署须使用 `api` 或 `web`，并在受信边界配置 TLS。

**升级已有 Native Hub 前先停写并备份**。快照改存到数据库旁的 `<db>.snapshots-<hub_id>`，不自动接管旧共享目录；旧签名令牌需要重签。已有实例请用绝对数据库路径及 `--expect-hub <hub_id>`，离线签名备份与核验见[Native 升级与恢复](docs/NATIVE_RECOVERY.md)。

**网络兼容变更**：内置控制台、`orch-cli`、节点配对与长连接、任务 MCP、HTTP 应用及快照传输仅对 `localhost` 和回环 IP 接受明文 HTTP。其他地址（含局域网私有 IP）须使用 `https://`，节点据此连接 WSS。控制台 API 只请求同源，不跟随重定向，成功响应限 32 MiB。Native 监听器仍是 HTTP；请在同机受信反向代理终结 TLS、转发 WebSocket Upgrade，并阻断外部直连后端。页面检查不能防止明文 HTML 被替换，必须直接从 HTTPS 入口打开。

### 3. 生成配对码并接入节点（`orch-node`）

在「计算单元池 → 添加单元 → 自由设备」中，`orch配对` 使用下方流程。如需免装 `orch-node`，原生 Hub 也可以通过 [ssh配对](docs/SSH_PAIRING.md) 在已授权的 Linux 主机上执行审批后的命令。

**节点必须升级**：先停写、排空任务并核对未完成会话。切换新 Hub 前升级全部节点，使用原 Hub 地址、节点 ID 和原状态文件重新连接，无须为此次协议升级重新配对。旧节点即便持有正确令牌，也会在 `Welcome` 前被拒绝（`4001`）；先核对 `attempt_version=1` 和软件版本，勿据此直接轮换凭据。尚未升级的节点不会接到任务。

```powershell
# 在控制面生成一次性配对码
cargo run -p orch-cli -- pair-create windows-desktop

# 与 Hub 同机的回环示例；其他电脑请改为已核验的 HTTPS 地址
cargo run -p orch-node -- --hub http://127.0.0.1:4890 --pair-code <orch_pair_...>
```

只在首次配对或主动轮换时传 `--pair-code`，不要同时设置 `--token` 或 `ORCH_NODE_TOKEN`。每个完整 Hub 地址（含工作区路径）和节点 ID 使用独立、仅运行账号可读的 `--state-file`。同一身份显式配对会轮换旧令牌。仅成功落盘后输出 `node_paired`，收到本节点的 `Welcome` 才接受任务。遇到配对超时、落盘失败、残留 `.pairing.tmp` 或握手拒绝，先核对远端节点与本地凭据，不要重复消费配对码或直接覆盖旧文件。状态文件并非加密保险库。

**升级注意**：旧的跨机 HTTP 状态文件会被拒绝。先核对原节点、在途任务和保留草稿并停写备份，再用经核验的 HTTPS 地址和新的独立状态文件配对。不要直接改写旧文件；同一节点重新配对会使旧令牌失效，原地址绑定的草稿也不会自动迁移。节点不再自动发布启动目录旁的项目。要声明本机工作区，显式传 `--projects-root C:\projects`，仅放入允许该 Hub 调度的项目。启用驻留还要提供 `--herdr-config`，详见[配置和验收](docs/HERDR_RESIDENT.md)。

升级前可在**已停写**的节点执行 `orch-node --inspect-scratch C:\OrchData\scratch --hub https://hub.example.invalid --node-id desktop`，替换为实际的临时工作区根、完整地址和节点 ID。只输出汇总，不配对、不连接 Hub、不修改目录。非零退出先人工核对，见[保留工作区与升级限制](docs/ARCHITECTURE.md#保留工作区与升级限制)。

若要启用 LAN Git，在持有主工作区的节点启动参数中添加 `--lan-git-source "AppA=ssh://git@build-host/repos/AppA.git"`（可重复）。`AppA` 必须是 `--projects-root` 下已发现的项目；远端地址只接受 SSH 或 HTTPS，不接受 HTTP，克隆不跟随 HTTP 重定向。地址由**执行节点**访问，使用该节点的 Git 凭据，不要在地址中嵌入密码或令牌，并核对 Git 配置未改写传输目标。未配置时会走快照；已明确配置但检出失败时，任务报错，不在空目录运行。

指定 `--apps-dir` 时，整批 TOML 在配对前检查。Webhook 的路径、鉴权与健康探测，以及 **LocalIpc 从普通文件改为双向命名管道/Unix socket** 的兼容要求，见[节点应用接入](docs/NODE_APPLICATIONS.md)。

### 4. 让外部 AI 通过 MCP 接入

- **升级需重新授权**：旧版外部 MCP 令牌在新版 Hub 上统一失效，不影响配对或浏览器登录。升级前先排空 Agent 任务。按客户端分别授权，即使同名也按完整编号撤销。授权清单不显示令牌原文；签发响应丢失时先刷新并撤销不确定的记录，再决定是否重签。不要把客户端密钥填入名称或写入日志。
- **HTTP MCP**：云端登录后，在「资源与接入 → 外部 AI」复制个人工作区地址，签发最小权限令牌，以 `Authorization: Bearer <令牌>` 调用。本地 Native 地址为 `http://127.0.0.1:4890/mcp`。
- **Native 管理**：在可信的独立终端设置 `ORCH_HUB_URL`、`ORCH_ADMIN_TOKEN`，不要设置 `ORCH_MCP_URL` 或 `ORCH_MCP_TOKEN`。使用 `orch-cli mcp-token-list`、`orch-cli mcp-token-create <名称> [逗号分隔的权限]`、`orch-cli mcp-token-revoke <token_id>`。CLI 签发默认改为仅 `tasks_read`、24 小时；需要写权限时明确指定。仅签发命令输出新令牌，禁止记录其 stdout。撤销回执 `revoked:false` 表示本次没有移除记录。云端使用本人登录后的网页管理。
- **Stdio MCP**：配置 `orch-cli mcp-stdio`、`ORCH_MCP_TOKEN` 和 `ORCH_HUB_URL`（云端使用个人工作区地址，去掉末尾 `/mcp`）。
- **CLI 提交与核对**：先升级 Hub，再升级 CLI。`dispatch-cmd`、`spawn`、`workflow-submit` 在发送前把含随机编号的 `orch-cli submission-lookup task <编号>` 或 `orch-cli submission-lookup workflow <编号>` 写入 stderr。stdout 仍是原任务或工作流 JSON。查询不需要原文件；查到已失败的任务也以 0 退出，不代表执行成功。`spawn` 仍走 MCP，其他创建和核对按下方选路；Native 管理凭据在两个入口共享编号。
- **脚本传入编号**：只在子命令前加 `--submission-key <32 位小写十六进制>`，如 `orch-cli --submission-key <编号> workflow-submit dag.json`。每次有意新建用新的随机编号，重提必须使用原请求、原工作区和原授权。切换客户端、重新授权或 Agent 换轮后不能按原编号找回，请让所有者核查任务历史。查无记录不证明未执行，禁止自动改号重投。旧服务不支持新接口时不降级。详见[提交契约](docs/ARCHITECTURE.md#mcp-编号与权限)。
- **CLI 传输上限**：stdio 单行最多 2 MiB（不含 LF 或 CRLF），超长行整体丢弃，返回 `-32600` 后继续处理下一行。REST、MCP 和快照下载的 JSON 响应最多 32 MiB，分块传输同样检查；超限不代表远端没有完成写操作。
- **账号管理兼容变更**：Web 与管理员 CLI 的 `account-remove`、`cooldown` 要求 Hub 支持条件更新。出现 `409` 时先刷新核对，不用旧接口强制覆盖。轮换保留原范围、配额与冷却，不能切换提供方。移除记录不会撤销供应商凭据。
- **租约兼容变更**：申请时须显式列出范围，不再接受空列表或 `*`；带 `object_key` 只认 Cloudflare 的单一 `snapshot:read` 或 `snapshot:write`。Cloudflare 的 JSON 凭据须为完整 R2 配置；旧的自定义 JSON、混合范围和无权限声明的请求应先迁移。
- **快照兼容变更**：`orch-cli snapshot-push <项目> <源目录>` 上传前请检查敏感文件；`orch-cli snapshot-pull <项目> <新目录或空目录>` 不再覆盖非空目录。项目 ID 不得含路径分隔符、`%`、`#` 或 `?`。Edge PUT 要求已知长度，包的 JSON 总上限 32 MiB。[快照排除项与迁移说明](docs/ARCHITECTURE.md#六快照的交付边界)。
- **CLI 选路**：使用 `orch_mcp_` 令牌或指定非空 `ORCH_MCP_URL` 时，`nodes`、`tasks`、`dispatch-cmd`、`workflow-submit`、`approve`、`reject`、`cancel`、`cooldown` 走对应工具，否则保留 Native 管理员 REST。显式 MCP 地址优先；独立地址必须单独设置 `ORCH_MCP_TOKEN`，不继承管理员凭据，也不能把它转用于另一 Hub 的 REST 操作。鉴权失败不切换通道重发。配对、签发和删除等管理员操作仍须走管理员接口或网页。`status` 可无凭据使用 `ORCH_HUB_URL` 或从标准 `ORCH_MCP_URL` 推导公开服务健康地址，不验证工作区权限。
- **保留与取消**：本地 Agent 退出后仍可能有待答问题或可续接草稿，重连不按 24 小时自动删除。请预留磁盘空间；归档前核对任务、备份与续接需求，详见[工作区升级限制](docs/ARCHITECTURE.md)。
- **写操作回执**：CLI 投递、回复、批准或工作流提交已入库但立即失败或取消时，保留标准输出中的有效 JSON 回执，进程以非零退出。主动驳回确认 `cancelled` 算成功。收到超时、不匹配的回执或非零退出时，先查原任务，不要把失败当作未写入。Web 副本默认断开父任务关联，原依赖和重试策略可在提交前取消继承。
- **等待与终端**：`wait <task_id> --timeout 60` 的秒数包含网络等待。`terminal <task_id> [lines]` 只确认已发送请求，输出 `snapshot_pending: true` 而非缓存画面；追加 `--wait` 需要额外的 `tasks_read`，最多等 3 秒看是否收到更新的非空画面。没有请求 ID，不能把并发捕获的画面归因于某次点击。
- **日志分页（旧客户端注意）**：`GET /v1/tasks/:id/events` 仍返回升序数组，但即使省略 `limit` 也最多返回 64 条（可选 1–64）。从 `after_seq=0` 开始，若 `X-Orch-Events-More: true`，用 `X-Orch-Next-After-Seq` 作为下一次的排他下界。MCP `tasks_status` 对应 `events_more`、`next_after_seq`。CLI `wait` 只输出最后一次 JSON，`events_omitted_through_seq` 标记先前已消费的游标。
- **追尾与回放**：`tail=1` 只取游标后最新的 N 条，仍按升序；`X-Orch-Events-Earlier: true` 表示此次省略了早段。Native `/v1/tasks/:id/stream` 不支持 tail，`limit` 仅控制回放页大小，取 `Last-Event-ID` 和 `after_seq` 的较大值。序号跨任务共享，跳号不是丢日志的证据；保留期和拥塞丢弃仍适用，不能把日志窗口当作完整审计记录。
