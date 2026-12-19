# Orchestrator 商用准入清单

**2026-12-13：未准入。** 这是基于 `main@7ffa1fc` 及未提交工作树的工程记录，不是发布候选的签名、线上回执或独立安全审计。只有在同一冻结候选上重跑准入检查、消除阻断项并取得外部验收证据后，才能改变结论。

## 产品与信任边界

- 覆盖 Native 本地、API、Web 模式及 NAccount 个人工作区 Edge 路径。执行节点、任务编写者和共享项目须受工作区所有者信任；可派发命令的用户实际能在节点进程权限下运行代码。没有面向不可信代码的隔离沙箱。
- 业务重试不是外部副作用的精确一次提交。变更外部数据的调用方须提供幂等键或人工确认；可能已发生副作用时不能仅凭掉线自动判为未执行。
- **首版必须支持 Herdr 可见驻留终端**。需独立证明项目和终端归属、同进程续轮、临时授权切换、打断与恢复；无头续接成功不能替代这项验收。
- 不把待开发的 Google Drive 工作区传输、真实 OAuth 同步派发、生产热升级或跨账号数据迁移当作已经可用的卖点。改变范围必须重新评审权限、撤销、备份和验收要求。

## 验收矩阵

| 编号 | 领域 | 现有证据 | 准入前还需要 |
|---|---|---|---|
| RUN-01 | 调度、审批、取消 | 工作流预检、跨页补位、递归取消、节点替换；SQLite 注入投递日志失败、迟到心跳、断联禁重放、同节点重复失败及离线写入中断；Native 巡检和本地 DO 冷启动恢复中断的 DAG；旧轮回执、日志、取消隔离；状态与日志按 Hub 接收时间入库 | 历史提前暂停记录；需实测节点崩溃和外部副作用核对。重试不是跨请求幂等 |
| RUN-04 | [单任务提交去重](ARCHITECTURE.md#单任务创建与核对仅工作区所有者-http) | Native 双写、DO 六路同编号仅一次 201，跨工作区隔离、异参 409、取消后查询；反向边失败回滚、已受理未投递错误可查、重提不再次发帧或扣租约；签名备份和本地 DO 恢复重提返回原任务 | 单任务与 DAG 编号分开，均不覆盖无编号旧入口、恢复点以后的记录或外部副作用；长期保留和摘要格式升级须验收 |
| RUN-06 | [DAG 原子受理与核对](ARCHITECTURE.md#dag) | Native 第三条边中断时新旧入口均零任务、零帧；多根按实时容量派发，预检和投递准备失败均能级联跳过。管理端并发同号、异参、跨工作区、恢复后原映射及 64 步读回。本地 DO 注入投递写入中断，修复前空闲在线节点巡检仍 `queued`，修复后原节点收到一帧，下游保持阻塞 | 已受理不等于已派发；执行与配额不在整图受理事务内。需验证持续存储故障、真实掉电、云端长期积压及大图时延 |
| RUN-05 | 节点尝试编号 | Native 和 workerd 以正确配对令牌测试握手缺版本、0 和 2 均为 4001，现有连接继续接单；无编号状态、单条/批量日志、画面均不生效。新版节点与隔离 Core 全流程通过 | 切换前先排空、升级所有节点并保留原配对。未验实体旧版升级、跨版本云端休眠恢复或真实发布回滚 |
| RUN-02 | 节点退出、工作区 | 模拟 WS、阻塞 WAN 响应、注入 shutdown、取消后 Ping；25 小时旧收据与 CustomCli 非零退出后原节点重试读回草稿；Hub、创建时间、节点和尝试绑定，排他占用；真 Git 锁定 worktree 回收失败保留收据、解锁重试成功；`--quarantine-scratch` 同卷原子隔离旧收据/无主目录且零文件删除 | **阻断**：未演练实体旧目录迁移；还需实体 Ctrl+C、慢磁盘退出时限、驻留终端与跨机 LAN 故障清理；取消按龄清理后需容量告警与归档 |
| RUN-03 | Native 启动与恢复 | 真实临时进程验证参数、端口、独占锁、两次派发后强制结束及两次重启、慢端隔离与未投递回队；`--inspect-db` 严格只读预检未绑定旧库与已绑定实例密文；[离线签名备份](NATIVE_RECOVERY.md) 验证 `--expect-hub`、混代拒绝，独立恢复副本读回审批、快照和合成租约 | 未验证机器断电、硬盘写满、实体节点上已执行但未确认的外部副作用；取消回执不代表远端已停 |
| DATA-01 | 快照 | 独立尝试对象、摘要校验、工作区前缀、本地 R2 隔离；两个 HTTP 屏障验证单进程内镜像排序；中文、空格和加号键的 CLI 推拉与本地 DO 签名下载；R2 定长流 32 MiB 读回，超 1 字节拒绝且旧对象仍可读；敏感文件排除、总包限额及 CLI 非空目录保护 | 多进程/跨节点写入仲裁与回执丢失语义；跨机 LAN/WAN 故障恢复、外部 R2 验签和对象过期策略需验收 |
| AUTH-01 | 身份与权限 | 本地 workerd 两个合成身份、PKCE、CSRF、MCP、WS、DO、R2 隔离；委派、显式租约与只写回执负例；子进程环境、日志原值/转义/分行脱敏；CLI、节点、HTTP 应用和快照拒绝远端 HTTP；Chromium 模拟远端 HTTP 发请求前拒绝、307 不跟随 | 真实双账号、会话失效和撤销；实际 TLS 终结与浏览器入口、日志/终端及托管凭据可见性和保留期、驻留进程实际环境 |
| AUTH-02 | 账号租约 | Native SQLite 并发刷新、审计故障回滚、重复窗口、旧窗口兼容；创建、覆盖和删除在 `RETURNING` 后延迟提交失败均不再误报成功。本地 DO 并发抢最后一份配额；两宿主并发创建、轮换、删除只有一次成功，拒绝过期冷却和删除后复活；真实 Chrome 双标签冲突保留草稿，轮换不扩大范围、不清配额 | 真实供应商短期授权、拒绝及撤销验证；真实旧库迁移和密钥轮换演练；不得把内部令牌当 Google 令牌。旧管理接口不具备代际保护 |
| AUTH-03 | 配对和本机实例 | 回环 HTTP/WS 覆盖重定向、错误回执、超大响应、配对占用和落盘失败、错误 Welcome、4001 分阶段处理；双库同键隔离、错密钥及缺快照根拒绝、同主密钥不同签名域 | 真实账号权限与文件 ACL、丢失凭据恢复、旧共享对象归属和恢复点摘要仍需验收，见 [Native 恢复](NATIVE_RECOVERY.md) |
| AUTH-04 | Loom 目录授权与身份回执 | 已复现旧版目录到期后 MCP 仍返回 `valid`；修复后本地 Worker 实测已保存的签名快照自然过期，浏览器、工具与资源入口均不再返回目录；验证撤回、错账号、时钟回拨、模糊写入回执、有界上游读取；另由 `loom-three-repo-smoke.mjs` 串联真实 `loom-daemon.exe`、真实 `NAccount`（SQLite `0001..0056` + `loom.binding.status`）与本地 `workerd` 验证自持密钥登记、未共享 LAN 设备剥离、丢 ACK 重启 `/receipt` 恢复及权威解绑后 `orch_binding_tombstone` 持久拦截 | 云端正式环境尚未登记 S2S 客户端凭据与启用生产目录上行；真实跨网设备及 Otter 联动待后续里程碑验收 |
| AUTH-05 | MCP 委派生命周期 | 普通 Agent 和驻留提问分域；尝试绑定、换轮及排队过期测试；实际本地 DO + 模拟节点验证普通 Agent 完成后委派读写均拒绝，跨工作区和改前缀拒绝，不落新任务 | 真实客户端授权、撤销、旧版切换及在途请求的处置仍需验收 |
| AUTH-06 | 外部 MCP 授权 | v1 换前缀仍拒绝；v2 列表无 bearer、同名按编号撤销、跨工作区无效、并发撤销只命中一次；Native 延迟提交失败不确认撤销、128 上限与冷启动；本地 Worker、CLI、双标签撤销，Native 归档和 DO 恢复点分别核对有效与已撤销状态 | 升级须全部重新授权，终止旧版入口。恢复时需独立核对冻结后的撤销，无法确认须隔离后全部撤销。未验真实外部客户端或生产降级 |
| UX-01 | 收件箱与资源 | Web 覆盖驻留审批、退出、混合凭据防护和回执校验；本地 Chromium 走审批、复核、窄屏、跨标签登出及重连；双标签旧答复 409、草稿不改绑；已提交后 504 保留编辑、原编号重提、单任务及两步工作流刷新后只读核对；未写入的 504 查无记录不重放，换账号清除编号 | `orch-cli turn-action` / `release` / `review` 与 MCP `tasks_turn_action` 已接入条件保护，旧无条件 REST/CLI/MCP 入口仍保留兼容。真实手机、慢网、长会话和无障碍检查；窄屏模拟不等于手机验收 |
| CLI-01 | CLI、MCP | 子进程覆盖选路、ID 编码、错误移除回执、stdio 关联错误、2 MiB 边界及超长行后恢复、32 MiB 响应头/分块上限、等待卡头/卡体、终端基线与条件 `turn-action` / `release` / `review`；真实 CLI 对临时 workerd 验条件冷却、移除、条件 `turn-action` 409/200、跨账号拒绝、受限写、驳回、取消与完整 u64 游标 | 真实客户端授权撤销及上游断网后的人工核对 |
| CLI-02 | [编号提交与核对](ARCHITECTURE.md#mcp-编号与权限) | 真实 CLI 经回环中继向 workerd 提交，已确认写入后截断响应，原编号核对及重提均为原任务，中继仅收一次。另验命令、spawn、DAG、同名授权隔离、只写投影和撤销；引擎验证同尝试重签、换轮与重试隔离。Native 签名归档和本地 DO 恢复后原有效令牌重提均取回原任务和工作流 | 不跨授权域去重；失效令牌、已换轮 Agent 须由所有者核查。需实际外部客户端及旧版本升级演练 |
| HERDR-01 | [首版 Windows 驻留](HERDR_RESIDENT.md) | 独立真实 Core、Native Hub 和节点，合成 App 布局与 Codex：两次提问、乱序打断、迟到工具、原进程继续、屏幕脱敏、错轮/错沙箱/错面板拒绝、17 次失败回收；离线取消、在途掉线不重放；成功任务离线释放，依次丢退出证明和 Hub ACK，两次重连补报，确认原宿主退出且保留结果 | **阻断**：未启动真实 Agent。须证明实际可见 App 与项目归属、真实只读环境、打断/继续及关闭、休眠和断联后的回收或人工恢复；宿主退出不证明所有后代退出 |
| DR-01 | 恢复、升级 | 本地 workerd 停写后仅复制 AccountHub 与 R2，校验任务、对象、密文租约与配额，旧 Cookie 无效；默认拒绝未绑定旧库，停机回读原任务保留且未补签；错密钥、错工作区、恢复空库、缺表、孤儿在途及 DAG 传播中断夹具，混代不通过基线 | **阻断**：旧库迁移单独验收；没有真实实例同一恢复点的备份、密钥版本、恢复和回滚证据。须记录云端恢复时间与丢失窗口 |
| REL-01 | 来源与交付 | 已移除未实现的通用 repair；工作树 WASM、Wrangler dry-run 与本地 workerd 读回合成构建标记，双域错版及错清单拒绝由 mock 覆盖 | **阻断**：历史稀疏清单不能代表当前候选；需固定干净提交重建、核对真实双域绑定和父回执并演练发布回滚 |
| OPS-01 | 长期运维 | 无换行、无效 UTF-8、超长 chunked 响应、阻塞 writer 和转义密集输出；本机 WS 终态、断联保留草稿和明确取消后立即断联；节点进程 `--inspect-scratch` 离线分类，异常返回非零；本地 Worker 静默未认证关闭 4000、替换旧代际 4002 且新连接可用 | 明确容量和延迟目标；验证长时间运行内存、Hub 侧积压、断连告警、日志脱敏、值班处置及支持与许可边界 |
| OPS-02 | 日志分页 | Native 700 条多页、SSE 重连与广播落后补读；本地 DO 的 WS 注入 64+6 条，含中文、换行和 NUL，验证分页、追尾、MCP 均隔离；Web 限 512 条及约 256K 字符 | 老客户端需要适配默认分页；未验证真实负载、跨保留窗口的审计完整性 |
| OPS-03 | [配对和限期记录](ARCHITECTURE.md#配对和限期记录) | Native 到期瞬间、负过期值、未删除或提交回滚的配对码均拒绝。双宿主分批清理、单表故障隔离；本地 workerd 无节点时的签发、补排、工作流修复和自动唤醒见第 12 项 | 未测云端 alarm 延迟和吞吐；旧工作区需要一次唤醒，离线副本和备份另管 |
| OPS-04 | Native 探针 | SQLite `StatementStatus::Run` 实测 32 节点心跳触发的全表计数从 32 次减为 0；连接变更和删除仍更新。查询失败或在线标志异常时返回 503、不发旧计数，复采后恢复 | 仅代表计数采样结果；未测真实值班告警、写入可用性及超时阈值 |
| APP-01 | 节点发现与应用 | 真实节点启动拒绝无效项目根和错误清单，不消耗配对；回环验证缺凭据不发送、健康检查与投递不跟重定向；Windows 真命名管道验证阻塞、回执、DAG 终态，普通文件不改写 | [兼容变更](NODE_APPLICATIONS.md)：应用需支持回执。Unix socket 分支、第三方真实应用和故障后的重复投递处理待实机核对 |

## 本地复验

1. `cargo nextest run --locked --offline --no-fail-fast`：230 项通过，14 个二进制，0 跳过（`77949ad3-d8dc-422f-982c-910733a4c731`），`cargo fmt --all --check` 与 `cargo clippy --workspace --all-targets --no-deps --offline --locked -- -D warnings`（及 `wasm32-unknown-unknown` 目标）均零警告通过。需 Git 支持 `worktree add --orphan --lock`（本机 2.42.0.windows.2）。`apps/orch-daemon/src/store/lease_tests.rs` 用读事务复现 `database table is locked: accounts`；内存库改用独立单连接，文件库保留 WAL 读池。两种模式的 HTTP 并发创建、轮换及删除均验证 200/409。另见 `crates/orch-engine/src/tests/staging.rs` 和 `apps/orch-daemon/src/store/scheduling_tests/{submissions,workflow_submissions,retention,health}.rs`。三节点读取夹具曾在 10 秒提前结束并报告 `FAIL + LEAK`，同一二进制单独复验通过；改按 30 秒载荷加 30 秒准备与收尾预算，超时报告节点、状态及进度，不改变生产超时。仅用合成凭据。
2. `node apps/web/build.mjs <NeuroDesign-checkout> --check`，依赖版本与 `LICENSE`/`packages/ui` 工作树状态由脚本校验；再运行 `node --test apps/web/tests/*.test.mjs .sba/tests/loom-enrollment-ui.test.mjs`（43 + 6 项通过，含 `dist/index.html` 与源码及 CSP SHA-256 一致性校验、设备实时遥测与低磁盘容量告警展示）。
3. 按 README 构建 release Worker 及 Native 二进制，运行 `node .sba/tests/worker-smoke.mjs --check-cli`。本地 DO 条件争抢 200/409、旧控制拒绝、退出证明幂等、错账号隔离、独立重算合成 R2 GET/PUT 签名和配额检查通过。`[profile.release] strip = "debuginfo"` 已消除 WASM `target_features` strip 警告。未联系外部 R2。具体交付限制见 [本地 Worker 候选](LOCAL_WORKER_CANDIDATE.md)。
4. 确认 4893 未占用、有当前 `target/debug/orch-node`、`target/debug/orch-cli`、本机 Playwright 和对应 Chromium，必要时通过 `NODE_PATH` 指定本机依赖。运行 `node .sba/tests/local-inbox-preview.mjs 4893 --check-browser --check-cli`，自动创建旧单 Hub 入口的临时 Worker、执行测试项目、停用节点、跑管理 CLI 和浏览器并关闭 Hub。已验 CLI 默认只读签发、列出、重复撤销。不要对现有 Hub 运行种子或处置脚本。
5. 本轮 SBA 本地套件 67 项通过，覆盖 `account-restore`、`first-publish`、`google-lease`、`identity`、`loom-enrollment`、`loom-contract-fixture`、`loom-binding-audit`、`loom-enrollment-ui`、`loom-uplink-preflight`、`preview-browser-vars`、`preview-draft-preflight`、`preview-origin`、`preview-rehearsal`、`preview-cleanup`、`preview-r2-restore`、`receipt-commit-interruption`、`retention`、`sba`、`workflow-recovery`（对应 `.sba/tests/<名称>.test.mjs`）。清理必须独立读回清单，Worker 去向不明则不继续删桶；只做 transport mock。新 verifier 不追溯旧发布 SHA。不要与使用同端口的 Worker 冒烟同时运行。
6. release WASM 构建后运行 `node --test .sba/tests/account-restore.test.mjs`（回环 4899）。合成 A/B、同一临时 issuer 与内存密钥，冻结点前已确认的任务、配额、MCP 授权状态和对象均保留；授权阶段两次本地停机至读回 3092 / 11122 ms，新增启动就绪检查及 OAuth 修复后复验 4547 ms。单任务提交阶段 2149 ms，增加工作流登记后 6165 ms，MCP 分域阶段 2228 ms。严格恢复缺授权表、缺提交表、丢编号、悬空指针、无效内部键、缺步骤或边均拒绝。不是线上 RTO/RPO，未验证真实密钥托管、并发停写或云端迁移。边界见[个人工作区](NACCOUNT.md)。
7. 按[驻留适配器](HERDR_RESIDENT.md) 构建并运行 `apps/orch-node/tests/herdr/isolated.mjs`。独立进程句柄实测 Windows Job 在成功释放、在途断联、节点异常退出三条路径均回收合成后代。首次夹具 25 秒等待短于生产退避，修正测试后观测到 30165 ms 重连及 `isolated Core stopped`。独立 Codex 只验证了启动参数帮助和离线协议导出，不以此替代桌面或模型验收。
8. `node .sba/tests/loom-account-chrome.mjs <playwright-core> <chromium> --check-native`（回环 4894 和独立临时 Native 端口，Playwright 1.61.0、Chrome 149.0.7827.55）。合成 A/B 隔离、跨标签退出清草稿、320px 详情与授权、凭据轮换冲突、冷却、移除、MCP 双标签撤销与刷新清令牌、Loom 签名目录授权、停用及重放拒绝通过。另验真实 Native 进程的安全响应头、内联脚本限制、Web 签发、CLI 访问和撤销后拒绝。不是实际 NAccount 或真实设备联调。
9. `node .sba/tests/loom-catalog-smoke.mjs`（回环 4898）在同一份未删除的目录上跨越租期，验证浏览器、`looms_list`、`orch://topology/looms` 和只读回执。`identity`、`loom-enrollment`、`loom-contract-fixture`、`loom-binding-audit` 四组 19 项通过，与第 5 项有重叠。
10. `node --test .sba/tests/google-lease.test.mjs`：旧版在 workerd 构造请求时报 `cannot prepare OAuth request`；本地运行时实测 `redirect: "error"` 不支持。修复后以 Miniflare 拦截全部出站，真实 WASM 和 DO 验 8 类异常响应（含 307、65537 字节、混合错误）不扣费也不转发凭据；刷新期间轮换拒发旧结果，65536 字节成功且只扣一次。未连接 Google。

11. `node --test .sba/tests/workflow-recovery.test.mjs`：内存 Miniflare 加载真实 WASM，测试入口只在夹具内注入 SQLite 触发器。依赖边写入中断后查无编号且四张表为空；投递状态写入失败时整图仍在，清除故障后手动触发 DO `alarm`，同一合成 WebSocket 节点不重连即可获取原步骤，重复巡检及重提不再发帧。未测云端 alarm 实际调度时间。
12. `node --test .sba/tests/retention.test.mjs`：旧版本在无节点时 REST 签发后没有 alarm。修复后核对 REST 和 MCP 的 7 天审计、30 天授权、60 秒配对码及更早截止时间；每类 260 条过期行分批处理，故障只报告表名，审批中断后清理失败不阻止 DAG 恢复。删除夹具内的 alarm 后重新构造 AccountHub 可补排；另用合成近期限记录等待本地 workerd 自行触发，空表后不再续排。第 3、6、10、11 项通过，恢复夹具本次停机至读回 1203 ms，不等于生产 RTO。
13. `node .sba/tests/loom-three-repo-smoke.mjs`（需 Node 22+ `node:sqlite`、相邻 `NAccount/melody-auth/server` 依赖与已构建 `Loom/target/debug/loom-daemon.exe`）：在隔离回环环境同时启动真实 `NAccount` Hono/SQLite（迁移 `0001..0056`）、真实 `Orchestrator` `workerd`（开启 `NACCOUNT_ORCH_BINDING_STATUS=1` 与 `ORCH_TEST_CATALOG_RECEIPTS=1`）及两个隔离 `loom-daemon.exe` 进程，实测 PKCE 登录、自持 Ed25519 安装密钥自动登记、未共享 LAN peer 过滤、截断发布 ACK 后重启经 `/receipt` 零重发恢复、浏览器与 MCP `looms_list` 一致读回、跨账号 `404` 隔离，以及 `NAccount` 权威解绑后的实时清理与墓碑封锁。不触碰本机正式配置或云端环境。

本机资源争用时曾遇到 Wrangler 开端口后第一次业务请求超时。预览夹具先在独立 60 秒预算内只读核验公开健康端点，不重试登录或写操作；业务请求仍沿用原超时。Chromium 不再依赖 CDP 留存 `no-store` 写响应体，改查浏览器状态、界面及独立登录的读回。快照 32 MiB + 1 的上传曾在 DO 提前拒绝时出现 `ECONNRESET`；在 Worker 转发前补长度检查后两轮冒烟均收到 413，原对象可读，仍保留存储端定长流验证。

授权边界：以上检查不提交、推送、部署或操作真实账号与生产数据。外部验收需单独确认目标实例、账号、允许写入的对象、回滚路径和停止条件。
