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

## 0.5.2 常驻应用（推荐）

临时评测与应用授权是两条独立路径。应用授权适用于受信的本地节点，拒绝 `orch-cloud-` 和 GCE；每个 Hub 工作区的每个 Forge 项目只有一份有效授权。单个点最长 7200 秒，应用令牌直到撤销，不受网页登录时长或 64 次临时额度限制。不要把应用令牌提交到 Forge 或传到节点。

1. 在前述节点私有配置中增加 `dataOrigin`（Hub 网页原点，不含路径），跨机须 HTTPS。若私有 WSL 无 Windows 挂载，`python` 填 `C:/Windows/System32/wsl.exe`、`wslDistro` 填发行版名，发行版内需有 `/usr/bin/python3`、Docker 和同一镜像；适配器经标准输入在内存加载。
2. 控制器私有配置移除 `hubToken`，设置 `hub` 为网页原点加 `/auth/application`、`hubTokenFile` 为本机私有目录的新文件、`application` 为 `{"workspace":"<Hub 64 hex 工作区 ID>","limit":2}`。每个策略设置 `slots`（默认 1，合计不得超过授权上限 1–16）。仅在可信专用目录明确开启 `approveEvaluator: true`。`hourlyMicros` 可选，按整机每小时微单位估算，不替代硬预算。配置、令牌、节点目录仅向服务账户、SYSTEM 和管理员开放；不要放在临时区、网络盘或仓库内。
3. 使用 `authorize.mjs` 生成公开码，在 Orch 设置的「CLI / 应用授权」核实项目、并发及全部目标后确认。领取窗口 5 分钟。可从「Forge 应用授权」查看或撤销；撤销后不允许新调用，已经运行的任务应在 Hub 单独核对。轮换时先排空，撤销，再签发到新私有文件，以相同权限原子替换旧令牌；控制器在目录刷新时重读并核对授权。
4. Windows 上在受信、固定的本机安装目录执行下列命令。安装器只接受绝对 C: 私有文件，实际派发固定的已知答案，按已启用语言分别验证 Docker、编译、执行以及第二次缓存命中。检查失败不注册；已存在的同名任务不覆盖。后台任务在当前用户登录时启动，非提权、隐藏、拒绝重复实例，异常退出一分钟后重启。它不绕过 Windows 登录或 Loom/Otter 所有者同意，不是系统服务。多项目共用配置数组；每个项目需独立授权。

```powershell
node apps/orch-compute/authorize.mjs C:/private/orch-compute.json
./apps/orch-compute/Install-Controller.ps1 -Config C:/private/orch-compute.json -CheckOnly
# 正式安装时运行下行，自动执行同一预检，无需再手工启动 Node
./apps/orch-compute/Install-Controller.ps1 -Config C:/private/orch-compute.json
```

调度控制权每 20 秒到期，续权失败的旧进程不可再写回。审批前由 Forge 持久记录任务和传输 ID，接管时先续租再从原 Hub 回执继续读取；未绑定或过期的点按重试策略处理。性能样本保存在令牌旁的 `.timing.sqlite`，不持久化源码、答案或可执行文件。任务状态通过 Hub WebSocket 消息唤醒长轮询（3 秒兜底）。应用模式下 Forge 在业务事务成功后向固定 Orch 原点发空通知，凭据仅能唤醒对应授权版本，不能投递任务。控制器以游标订阅 20 秒长轮询，完成和入队均可唤醒；空闲 8.5 秒补查并续租，有待办时 700 ms 复查。仅单机单普通作业合并领取，最多 4 点一起提交事务；基准独占。

应用模式中压缩输入超过 16000 字节时使用单独的加密对象和一次性下载凭据，最多 16 MiB 压缩内容，解压上限 32 MiB。第一次下载锁定随机传输 ID，同一进程遇断流按已收字节以 Range 续传，校验长度与摘要后确认消费，再解密校验认证标签及项目身份。服务端最多允许 6 次读取；未使用的对象 30 分钟过期，消费或到期后由闹钟清理。上传与进程丢失仍按点恢复，不对已消费凭据重放。

### 个人本机与专用并发

Windows 可在仓库根目录用 PowerShell 7.2+ 分两步准备。`%LOCALAPPDATA%\Orchestrator` 须已存在且仅本人、SYSTEM 和管理员可访问，使用本机已核对的镜像 ID。首次仅安装私有副本；重复运行校验内容，不覆盖已有配置或程序。离线检查直接调用已安装的 `task.mjs`，不连接生产 Hub，不代替授权预检。

```powershell
$init = @{
  NodeExe = (Resolve-Path target/debug/orch-node.exe).Path
  ForgeRoot = (Resolve-Path ../Forge).Path
  Image = 'sha256:<已核对的本地镜像 ID>'
}
./apps/orch-compute/Initialize-PersonalForge.ps1 @init
node apps/orch-compute/tests/check-personal-install.mjs
# 仅在确认自己的项目和工作区、且项目尚未绑定后执行：
./apps/orch-compute/Initialize-PersonalForge.ps1 @init -Project $project -Workspace $workspace
```

第二步在私有目录独占新建 `operator.json`，不直接写入线上授权。按 Forge 的 `docs/ORCH.md` 绑定该配置中 `binding` 的摘要，再进行以下配对和授权。安装常驻任务时使用私有目录中的 `controller\Install-Controller.ps1`，不要让计划任务直接加载开发工作树。

在仅本人可写的 `%LOCALAPPDATA%\Orchestrator\PersonalForge` 放置受信的 `orch-node.exe`，工作区只设 `projects\Judge`，按上文配置适配器、项目绑定和私有文件。控制器单项目配置使用 `personal: true`、`https://orch.yamiyu.com/auth/application`、`https://forge.aiaimimi.com`，令牌文件位于该私有目录，首个策略指向 `personal-` 加随机 16 位小写十六进制节点 ID、`Judge`、`local`。在专用工作区增加 `compute.slots`，如 `{"slots":2,"binary":"C:/Program Files/nodejs/node.exe"}`，binary 必须和 nodeBinary 完全相同。

登录 Orch 设置，点击「复制本机接入码」，5 分钟内在本机执行下列配对。令牌不放到命令行。`--browser` 只预填公开挑战；核对绑定的项目、节点、路径及槽位再确认，成功后使用上面的预检和安装流程。个人模式由控制器托管节点，控制器关闭时通过标准输入 EOF 通知节点退出。已有配对勿重复操作。

```powershell
$config = Join-Path $env:LOCALAPPDATA 'Orchestrator\PersonalForge\operator.json'
Get-Clipboard -Raw | node apps/orch-compute/personal.mjs $config
if ($LASTEXITCODE -eq 0) { node apps/orch-compute/authorize.mjs $config --browser }
```

Loom/Otter 的专用 `build` 或 `Judge` 目录也可按相同方式提供 `compute.slots`，重连生效。未配置的托管节点仍为单槽；专用目录只接受固定程序执行 `task.mjs`，不开放 Herdr、通用编译或文件回传。实际并发还受硬件、策略、授权、压力与独占规则限制。节点私有配置可设 `sandboxPool: 2`（默认 0，最多 16），只为普通单步任务预创建从未运行的容器，按 Docker 引擎、镜像和完整沙箱限制匹配，一次领取；15 分钟过期，下次补池时回收。不会复用已执行用户代码的容器。

三级编译缓存需各策略显式指定相同的 `trustGroup`。节点加密 SQLite、控制器内存之外，应用模式用项目绑定派生密钥加密共享产物，按工作区、项目、授权版本和信任组隔离。远端每工作区最多 64 项，24 小时到期；不可用时重新编译，不缓存成绩。隔离验收在 `--otter-proof --forge-application` 的既有命令前设置 `E2E_SLOTS=2`、`E2E_POOL=2`、`E2E_POINTS=6`，另核对实际并发和批量预约。

### 个人池扩展到一台 Windows Otter

不得使用测试 hostId、配对码、临时证书或夹具公钥。先核对 SSH 主机密钥、`COMPUTERNAME`、当前用户及其 WSL `ForgeNode` 下固定镜像。PC1 使用前文 `$init`，运行以下命令只做旁路准备，不改计划任务或生产授权：

```powershell
./apps/orch-compute/Initialize-PersonalForge.ps1 @init -StageOtterController
./apps/orch-compute/Stage-OtterForge.ps1 -Peer $peer -Computer $computer -ForgeRoot $init.ForgeRoot -Image $init.Image
```

PC1 的候选目录是 `PersonalForge\controller-otter`。PC2 的 `%LOCALAPPDATA%\Orchestrator\OtterForge` 只接收固定适配器、评测器、离线检查和签名 Node 副本，在 PC2 生成独立评测密钥；拒绝覆盖已有目录。`--otter-candidate` 只用私有副本，不能用于正式授权。正式接入前在 PC2 核对受信的 Node 22.19+ 安装，用下列命令检查固定路径。不把用户密钥、应用令牌或 PC1 配对状态分享给 PC2。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Orchestrator\OtterForge'
& 'C:\Program Files\nodejs\node.exe' "$root\tests\check-personal-install.mjs" --otter
```

1. 按 [Loom 接入前提](LOOM_COMPUTE.md) 配置生产 S2S（登记 `loom.enroll.consume`、复核 `loom.binding.status`）、绑定复核开关、签名源和两端独立固定的公钥。个人登录凭据不能代替服务凭据。只对正式 `loom orch devices` 返回的精确主机使用 `otter-enable`，由设备所有者批准 `$root\projects`，不启用通用目录或 Herdr。
2. 核实当前工作区内真实 `orch-loom-<64 hex>` 的 `loom-managed-v1`、`loom-otter-v1`、唯一 `loom-eval-v1:1:C:\Program Files\nodejs\node.exe` 及 `Judge`。在 PC1 同一私有目录新建候选配置和新令牌路径，保留项目、工作区、绑定和首个策略；第二策略只使用该节点、该程序、专用密钥和对应镜像，`local`、`slots: 1`、`approveEvaluator: true`。密钥仅经受信安全通道传给控制器，不经日志或命令行。两槽加一槽时 `application.limit` 必须为 3。个人配对入口不接受双机配置。
3. 两机就绪且核准轮换后才排空并停止旧控制器，撤销旧授权，使用 `authorize.mjs` 为新配置申请永久授权。用候选目录的 `preflight.mjs` 预检；验证后再切换同一个受限登录任务，不并行启动控制器。失败时恢复原目标也需重新签发，旧令牌不能复活。运行中 PC2 离线、心跳过期或执行模式变更时，只移出 PC2，不将其定向任务伪装成本机成功。

### 2026-12-31 自动联合验收（隔离环境）

- `--forge-application`：启用上述双槽、预创建和 `E2E_PREFLIGHT=1`，作业 `1ecf1db2-fa78-4250-a963-3ed044b42a17` 的 6 个点全部成功，峰值 2，验证批量预约、10 MiB 随机输入、应用唤醒、项目缓存和撤权后拒绝。该组使用本机 Otter 测试身份。
- `Invoke-OtterNativeUi.ps1 -Forge`：PC2 经 Loom 原生 LAN TLS 完成定向编译 `task_b68fb11e740fa231`，回收的 `proof.obj` 共 500547 字节，SHA-256 为 `7bebe26eb40584a1dc2ebd069da0dfe688a5fa34215ff641343449b2aa10543a`。开启 `E2E_WARMUP=1`、`E2E_POINTS=16`，两机预检 12 项，含一次跨机 C++ 复用。作业 `54e34ffd-076a-42ad-a9a6-3dafa6fa13d4` 的 16 个独立任务全部成功，分布在两台物理机，榜单包含本次提交。已验证关闭监听、撤销隔离授权、停止接收端及注销一次性任务。
- 两组均使用隔离的 NAccount 身份、Orch 工作区和 Forge 数据。真实设备回执不能证明生产个人密钥有效或生产常驻授权已启用。个人登录密钥按应用授权快照（相邻仓库 `NAccount/docs/API_KEYS.md`）校验；生产认证失败时不重放，不将门户令牌用作 Orch 凭据。
- PC2 扩容复验：Windows `CODE` 定向任务 `task_c72c4d8dd348e8b7`，Forge 作业 `27e79073-d3d4-4565-8c23-e777795bea4c` 两台物理机 16/16，预热 12 项，跨机复用 1 次，临时接收端已退出。另在 PC2 私有目录用候选运行时通过 Python、C++、Rust 冷热各一次；没有为该测试身份申请生产权限。

## 原 Forge 优化迁移清单

对照 Forge `5b93a8d` 的生效策略，以下路径均相对于 `apps/orch-compute/`；不恢复已经撤回的实验。Forge 只保留业务约束、成绩校验及事务性回执。

| 能力 | 当前所有者与行为 |
|---|---|
| 1. 热节点优先 | `plan.js`、`placement.js`：成功且确认驻留后才记 30 秒热度，断联清空 |
| 2. 同提交多点 | `engine.py`、`task.mjs`：可复用编译产物，普通单步 Python 冷启动在运行容器内先检查语法再计时，后续只复用检查证明，不复用执行结果；命中时不回写相同二进制 |
| 3. 跨提交复用 | 按作用域、所有者、源码、语言、SDK、依赖、构建限制及环境隔离；运行参数不参与编译键，基准及分段等不适用路径不复用 |
| 4. 缓存淘汰 | 节点加密 SQLite 默认 `cacheEntries:32`、`cacheMB:128`，新增时还受可用空间 1/16 限制。仅显式配置相同 `trustGroup` 的本地节点可共享同项目、所有者、版本、源码、依赖和镜像下的普通 C++ / Rust 成功编译产物；控制器内存最多 64 项，单项 Base64 ≤64 KiB、有效 10 分钟，超出只用本机缓存 |
| 5. 异构启动 | `plan.js`、`placement.js`：最近 120 秒内最多 3 个启动样本，比较持续慢启动与健康同伴 |
| 6. 资源压力 | CPU ≥85%、可用内存 <1536 MiB、磁盘 <4 GiB 时优先健康余量 |
| 7. 链路恢复 | `controller.js`：不以同步时间替代心跳；恢复期优先短点，不永久饿死长点 |
| 8. 公平轮转 | `placement.js` 参赛者轮转，`pool()` 对实际占用资源的项目轮转，跨项目共享在途槽位 |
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
$env:E2E_PREFLIGHT='1'
node .sba/tests/loom-three-repo-smoke.mjs --otter-proof --otter-test-exe $otterTestExe --forge-application
$env:E2E_PREFLIGHT=$null
$env:E2E_WARMUP='1'; $env:E2E_POINTS='16'
./.sba/tests/Invoke-OtterNativeUi.ps1 -Peer $peer -Computer $computer -LanIp $lanIp -PeerRustc $peerRustc -TestExe $otterTestExe -Forge
$env:E2E_WARMUP=$env:E2E_POINTS=$null
```

2026-12-30：应用模式在本机隔离 workerd、Loom、Otter、Docker 验证 10 MiB 随机输入，沙箱核对摘要。另用真实 PC1 + PC2 通过原生 LAN TLS 与普通用户隔离 Otter 完成 16 点，预检 12 项，含一次跨机 C++ 编译复用。物理测试使用隔离工作区会话，不签发生产凭据；SSH 仅用于准备与收尾，测试后核对临时接收端退出及授权撤销。退出网页登录和运行中跨越 1 小时由 `application-access.test.mjs` 推进时钟验证，不是实际一小时浸泡。云预算仅使用离线提供方。
