# Orchestrator 架构与性能设计规范

Orchestrator 是一个**纯任务路由与多维资源编排中枢（Pure Task & Resource Router）**。控制面自身不执行编译、代码生成或重计算，所有编排状态机统一收敛在平台无关的纯 Rust 核心库 `orch-engine` 中。

## 一、分层模块架构（零业务重复）

1. **`orch-protocol`**：跨 `wasm32` 与 Native 共享通信契约（支持单条与 `TaskLogBatch` 微批事件帧、DAG 流水线、人工审批门禁、受限令牌权限等）。
2. **`orch-router`**：Ray 式软亲和度评分器 + Kahn 无环图（DAG）拓扑排序校验器 + 网络感知 `LocalClosedLoop` / `LanGitWorktree` / `WanSnapshot` 决策器。
3. **`orch-vault`**：主密钥轮密钥预展开的 `AES-256-GCM` 信封加密（KEK/DEK 分离）、账号池 `429` 冷却自动故障切换与滚动配额窗口、AWS SigV4 R2 预签名 URL 生成及 `orch_mcp_...` 最小权限令牌签发。
4. **`orch-mcp`**：对外标准 JSON-RPC 2.0 MCP Server 协议核（支持 Tools 渐进式分类披露、Resources 与 Prompts）。
5. **`orch-engine`（共享状态机）**：`ports.rs` 定义 `HubStorage`、`NodeSignalSink`、`EntropyClock`，供 `orch-daemon` 和 `orch-cf-worker` 各自适配。工作流依赖、任务状态、节点会话、路由派发、资源租约和 MCP 适配分别由 `workflow`、`tasks`、`nodes`、`dispatch`、`resources` 和 `mcp` 模块负责；宿主仍使用 crate 根导出的 `OrchestratorEngine` 和三个 trait。
6. **`orch-drivers`**：内置 `Codex`、`Claude Code`、`Gemini CLI` 驱动，`Loom`、`Beaver` 与通用 `.toml` 应用适配器，以及支持**内容寻址增量差异打包（Delta Snapshot）**的工作区归档器。

## 二、核心性能优化设计

1. **按反向依赖边推进 DAG**：`task_deps` 通过 `(upstream_task_id, downstream_task_id)` 定位直接下游，不扫描全部历史任务。上游成功时还需检查下游的其他父任务；任一父任务失败或取消优先于等待，全部成功才进入审批或派发。
2. **热字段关系化索引与 `prepare_cached` 预编译语句**：将 `nodes.online`、`tasks.(state, assigned_node_id)`、`accounts.(provider, priority)` 抽为原生索引列，配合 SQLite WAL 内存页缓存与 `prepare_cached`，消除热路径重复 SQL 解析与全表反序列化。
3. **无锁原子探针与读写锁分离**：`orch-daemon` 使用 `AtomicUsize` 维护在线节点计数，使高频 `GET /v1/health` 零锁、零 SQLite 查询返回；WebSocket 发送通道采用独立 `RwLock` 与控制面存储解耦，并提供 `GET /v1/tasks/:id/stream` SSE 实时推送流。
4. **25ms / 64 行自适应微批日志合并（`TaskLogBatch`）**：`orch-node` 自动将高频构建/Agent 输出聚合成微批帧，控制面在单个 SQLite 事务内批量落盘，最高降低 **64 倍** WebSocket 唤醒次数与磁盘事务开销。
5. **工作区快照**：`pack_workspace_snapshot_delta` 可按调用方提供的基线省略未变文件，自动 WAN 推送使用全量包。解包先校验路径、大小、内容摘要和增量基线，再逐文件替换，最后清理不在清单中的受管文件。清理与打包共用排除规则：Git 元数据、构建缓存、SQLite、临时文件、链接以及超过 16 MiB 的文件不参与镜像。快照根目录是镜像目标，不要用它保存应长期保留的其他受管文件。单文件替换不等于整目录事务。
6. **无外层全局锁 `&self` 内核 + 4 路并发 SQLite WAL 只读连接池**：`orch-engine` 与 `McpBackend` 采用内部同步 `&self` 契约，`orch-daemon` 通过 `1 写 + 4 只读轮询` WAL 连接池让高频 HTTP/MCP 读取在多核间并行无阻塞执行，同时限制 `2 MiB` 请求体上限防止内存耗尽。
7. **选路热路径零堆分配与严格 RFC1918 私有网段校验**：`orch-router` 在节点评分阶段仅对最终胜出节点构造解释字符串与同步计划，并使用 `Ipv4Addr::is_private()` 精确校验私有网段（杜绝 `172.64.x.x` 等公网段误判为内网）。
8. **动态 UTC 预签名、自动 TTL 裁剪、失联节点摘除与配对凭据原子持久化**：零外部依赖计算实时 AWS SigV4 UTC 时间戳；按单任务 `10,000` 条事件上限与过期配对码/审计保留期自动回收存储；守护进程后台巡检与 Cloudflare DO `alarm()` 自动摘除静默断电失联节点并触发任务重路由；`orch-node` 支持本地凭据原子落盘、零发包内核路由表真实局域网 IP 探测与带抖动指数退避重连。
9. **WAN 快照**：实际向目标投递时才生成快照键和票据。在线源将工作副本打包一次，先发布到本次专属对象，再尽力刷新 CLI/离线用的 `latest`；旧版源节点可忽略镜像地址，不影响专属对象读取。外部 R2 的 GET 和 PUT 绑定同一账号，控制面内建端点用同键 HMAC 票据。本地文件以同目录重命名发布，仅清理超过一天的受管暂存文件。云桶需要配置 `orch-staging/` 前缀过期；没有自动修改现存桶规则。
10. **生产就绪安全与全生命周期完备性**：边缘端采用 WebCrypto `crypto.getRandomValues` 硬件级随机源；OAuth2 `refresh_token` 换取短期令牌严格执行 RFC3986 编码并同步落库配额审计；内置完整 CORS / `OPTIONS` 预检、节点与账号安全删除（`DELETE /v1/nodes/:id`、`DELETE /v1/accounts/:id`）、MCP `tools/list` 按授权 Scope 动态裁剪及前端管理台全量 DOM 转义防护。

## 三、工作流提交契约（HTTP / MCP 共用）

节点会话不以 `node_id` 单独判定所有权：Native 协调调度写入与连接换代，Edge 同步比较 SQLite 当前会话与 WebSocket attachment。升级前无会话标识的 Edge 连接须重新认证。`4002` 表示该连接已被另一连接接管；新版本节点会退出而非与替代者反复抢占。

- `step_key` 和 `after_steps` 里的名称均去掉首尾空白，区分大小写；空步骤名、重复步骤名、未知步骤、自依赖和环均拒绝。重复引用同一父步骤只保留第一次，响应 `step_task_ids` 使用规范化的键。
- `orch-router::plan_workflow_dag` 保留既有拓扑顺序：初始无依赖步骤按键排序，同一父步骤的后继按输入顺序入队。`orch-engine` 直接消费任务及父步骤的位置，无需复制任务载荷或再次按名称查找。
- `task.depends_on` 是已存在的任务 ID，不是本工作流的步骤名。提交会在创建首个任务前检查全部外部 ID；实际处理每一步时再读上游状态。该预检不意味着存储错误或派发错误时会回滚已创建的任务，也不意味着工作节点上的副作用可撤回。
