# Forge 评测计算单元

`apps/orch-compute` 是由 Orch 管理员运行的调度进程，不是安装到每台机器的常驻代理。它读 Hub 目录、按项目授权选点并通过 Hub 的 `build_test` 派发固定评测入口。节点仍由 `orch-node` 或 Loom 管理；不会让 Forge 直连机器。Forge 保存题目、提交、检查点、成绩和榜单，不持有 Hub 令牌或云密钥。

## 配置一条链路

1. 选择可信的专用主机或 VM、独立系统账户与只允许管理员改动的工作区。不要允许参赛者、其他 Agent 或不可信仓库改写其脚本、解释器或配置。节点所有者能看到解密后的评测内容；不要把隐藏题库发给不可信设备。准备 Node.js ≥22.19、Python 3.12、Linux 容器 Docker 和预置镜像。使用 `docker image inspect --format '{{.Id}}' rust:1.98.0-bookworm` 获取本地镜像 ID，不用浮动标签执行。
2. 按节点原有方式向 Hub 开放该工作区。普通节点要求主工作树；Loom 的托管节点要求 `orch-loom-` 前缀和 `loom-managed-v1` 标签，云节点使用 `orch-cloud-`。从 `/v1/nodes` 核对 `node_id`、工作区 `project_id` 和真实心跳。Loom 仍需所有者授权，见 [Loom 接入](LOOM_COMPUTE.md)。
3. 将本仓库 `apps/orch-compute/` 中的 `task.mjs`、`engine.py`、`wire.mjs`、`calibrate.py` 和 Forge 的 `evaluator/` 整个目录并列放在该工作区根目录。`compute.path` 只写工作区外的节点私有 JSON 绝对路径。该 JSON 形如下面的模板。`key` 为每台节点独立生成的随机 32 字节小写十六进制值，不能与项目密钥复用。只给服务账户读权限，并允许它在私有目录写相邻的 `.sqlite`。Windows 上使用 ACL，不只依赖文件 mode。

```json
{
  "key": "<64 hex>",
  "python": "C:/Python312/python.exe",
  "docker": "C:/Program Files/Docker/Docker/resources/bin/docker.exe",
  "profiles": {"standard": "sha256:<64 hex>"},
  "dependencies": {}
}
```

4. Forge 管理员按其 `docs/ORCH.md` 绑定项目。控制器的私有 JSON 如下，路径、原点、配额及占位符均须替换。`project` 是 Forge 项目 UUID，`workspace` 是 Hub 工作区 ID，不是磁盘路径。`profiles`、`dependencies` 与节点侧保持一致（包括键顺序）。`nodeBinary` 是目标机的绝对路径。仅允许 HTTPS 或本机 `http://127.0.0.1:端口`，不跟随重定向。

```json
{
  "hub": "https://hub.example.org",
  "hubToken": "<Hub bearer>",
  "forge": "https://forge.example.org",
  "project": "<project UUID>",
  "binding": "<project secret, 64 hex>",
  "policies": [{
    "node": "<node_id>", "workspace": "Judge", "name": "评测机一",
    "location": "local", "memoryMB": 512, "paused": false,
    "nodeBinary": "C:/Program Files/nodejs/node.exe",
    "profiles": {"standard": "sha256:<64 hex>"}, "dependencies": {},
    "languages": ["python", "cpp", "rust"],
    "key": "<node key, 64 hex>", "approveEvaluator": false
  }]
}
```

5. 上例 `hubToken` 只适用于原生 Hub。NAccount 托管版将 `hub` 设为已登记的网页原点加 `/auth/evaluation`，用 `"hubTokenFile":"C:/private/new-grant"` 替代 `hubToken`。在仅服务账户可读写的私有目录使用未占用文件名。执行 `node apps/orch-compute/authorize.mjs C:/private/orch-compute.json`，在 Hub 设置的 CLI 授权栏粘贴公开码，核对账号、节点、工作区及 Node 路径。终端只在原机写入短期令牌；不复制网页登录 Cookie。每个项目单独授权，最多 16 台，仅 `Judge` 主工作区或托管 `build`，仅允许系统 Node 或 Windows Scoop 的 Node 安装路径。普通编译授权不通用。每次授权最多 64 个 Hub 任务（含分块），最长 1 小时，网页退出即失效；提前留出在途时间，过期须重新授权、重启控制器并在网页核对未完成的任务。
6. 在 Orch 仓库执行 `node apps/orch-compute/controller.js C:/private/orch-compute.json`。同一 Hub 的多个不同项目使用同一进程、配置数组、共享在途表；每组只运行一个调度写者。根据节点能力收窄 `types`、`languages`。基准节点在已安装的工作区执行 `python -I -B calibrate.py standard`，将输出的标定映射填至策略的 `calibrations`。变更配置须重启，退出时等待在途任务；重新派发前先核实旧任务状态。

默认在 Hub 人工审批，传输分块也可能产生审批。仅在管理员已授权并锁定上述专用环境时设置 `approveEvaluator: true`，控制器核对回执对应的请求后才批准。提交响应不明时按原键查找，不以新键盲重投。取消或失去归属时取消对应 Hub 任务，不操作其他项目任务。凭据不能放进源码、参数或日志。输入和结果通过压缩、认证加密的分块传递；Hub 能看到路由、密文长度和时序。解码上限 32 MiB，分块 16 KiB，暂存过期 30 分钟。沙箱禁网、只读、不挂宿主目录、不拉取镜像；评测器和宿主均属于可信边界。

## 原 Forge 优化迁移清单

对照 Forge `5b93a8d` 的生效策略，以下路径均相对于 `apps/orch-compute/`；不恢复已经撤回的实验。Forge 只保留业务约束、成绩校验及事务性回执。

| 能力 | 当前所有者与行为 |
|---|---|
| 1. 热节点优先 | `plan.js`、`placement.js`：成功且确认驻留后才记 30 秒热度，断联清空 |
| 2. 同提交多点 | `engine.py`、`task.mjs`：可复用编译产物，普通单步 Python 冷启动在运行容器内先检查语法再计时，后续只复用检查证明，不复用执行结果；命中时不回写相同二进制 |
| 3. 跨提交复用 | 按作用域、所有者、源码、语言、SDK、依赖、构建限制及环境隔离；运行参数不参与编译键，基准及分段等不适用路径不复用 |
| 4. 缓存淘汰 | 节点加密 SQLite 缓存限制 4 项、24 MiB，失配重建 |
| 5. 异构启动 | `plan.js`、`placement.js`：最近 120 秒内最多 3 个启动样本，比较持续慢启动与健康同伴 |
| 6. 资源压力 | CPU ≥85%、可用内存 <1536 MiB、磁盘 <4 GiB 时优先健康余量 |
| 7. 链路恢复 | `controller.js`：不以同步时间替代心跳；恢复期优先短点，不永久饿死长点 |
| 8. 公平轮转 | `placement.js` 参赛者轮转，`pool()` 对实际占用资源的项目轮转，共享节点互斥 |
| 9. 并行与短尾 | 空闲节点拆点，慢节点遇更快同伴只短暂让位；验证分批、负对照串行 |
| 10. 可续租 | 本地 45 秒、每 10 秒续期；云端 90 秒、每 25 秒续期，按点关联令牌 |
| 11. 失联接管 | `placement.js`、`plan.js`：约 12 秒让位窗口、最多 3 次尝试，避免重复交给失败节点 |
| 12. 错误分类 | 传输或节点故障走 `infra`；程序超时、错误答案等为判题结果，不当作掉线重跑 |
| 13. 分段续算 | `hub.js` 将已认证进度写回 Forge；接管只从已确认的检查点继续 |
| 14. 专机约束 | 仅在项目授权且能力匹配的目录内调度，指定机器不静默漂移 |
| 15. 标定 | `calibrate.py`：8 次去首、取中位数及 MAD；基准约束有效期 24 小时、MAD 上限 15%、漂移上限 25% |
| 16. 分段耗时 | `controller.js`、`hub.js`：`elapsedMs`、`submitMs`、`eventMs`、`blocks`、`samples`，区分启动、请求、清理与命中 |
| 17. 连接复用 | `hub.js` 复用原点客户端和 Node fetch 连接池，失败查回执而非重放 |
| 18. 云预算 | `budget.js`、`gce.js`：先预留再开机，超期、暂停或空闲停机，未知状态冻结 |

## 可选云实例控制（默认关闭）

仅接管一个已登记的既有云实例，不创建、删除或 SSH 登录。只在单项目配置中加顶层 `gce`：`node` 必须匹配 `location: "cloud"` 的策略；另需 `projectId`、`zone`、`instance`、数字字符串 `instanceId`、私有本机绝对路径 `ledger`、`maxSeconds`（1–86400）、`reserveMicros` 和 `policy`。实例须带 `orch-node=<node>` 标签并在提供方设置不超过该上限的 `maxRunDuration` 和 `STOP`。仅经授权的操作进程可注入完全匹配的 `ORCH_ALLOW_GCE=projectId/zone/instance` 和最小权限 `GOOGLE_ACCESS_TOKEN`。

`policy` 含 `enabled`、`paused`、`budgetMicros`、`creditMicros`、`expires`、`idleSeconds`、`needsReceipt` 和 `statement: {validUntil, balanceMicros, billedMicros, reservedAt}`。时间戳为 Unix 毫秒；金额为同币种微单位，`reservedAt` 是对账时已预留的累计金额，不是时间。仅 `cloud` / `preferCloud` 的有效需求可触发开机。为每台 VM 保持唯一持久账本，不因停机推断退款。若状态为 `pending` / `unknown`，即使心跳仍在线也不派发。先在提供方独立核对操作和实例，再由管理员使用 `guard.confirm(operation)` 以账本原操作 ID 读回；不要重建账本或重发请求。提供方硬停止是控制器离线时的保护，不保证实时账单。

## 验证

```powershell
node --test apps/orch-compute/tests/*.test.js
cargo build --locked -p orch-daemon -p orch-node
```

从相邻 Forge 仓库执行 `npm run e2e`，详见其 `docs/ORCH.md`。从本仓库运行原生联合测试，`$otterTestExe` 为相邻 Otter 当前构建、包含 `loom_compute::tests::joint_real_loom` 的测试程序绝对路径，先满足 [Loom 验收](LOOM_COMPUTE.md) 的构建条件：

```powershell
node .sba/tests/loom-three-repo-smoke.mjs --otter-proof --otter-test-exe $otterTestExe --forge-evaluation
```

2026-12-30 隔离验收：真实 Loom、Otter 测试接收端、workerd Hub 与 Docker，1 个 Otter 执行器、0 个 Loom 本机执行器。Forge 榜单收到 4 点，任务为 `task_s4250f44afec3aa64e0558ae60971c5ee`、`task_s057b710c0eea03655dd9c006506b1620`、`task_s7c1ee9190e0a61974451a6362a3ac777`、`task_s0faf5a2d1b902f17950446fff8319c85`。这是同机隔离联调，不是物理 PC2 验收。云预算和回执使用离线提供方测试，未操作付费主机。
