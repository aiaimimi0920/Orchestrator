# 云端计算单元与人工交接

## 设备直连

1. 在带 Linux 安装包的公网 HTTPS 控制面选择「计算单元池 → 自动配置」，或「＋ 单元 → 设备直连」。服务商是管理员选择的分组，不是厂商认证证明。不会代登录、创建云环境、开放网络、安装 Rust 或修改仓库。
2. 在自己控制的隔离 Linux x86_64 环境运行弹窗里的 Bash 命令（需要 curl、sha256sum、mktemp、Python 3、可执行的私有目录、出站 HTTPS/WSS）。从当前 Hub 下载并核对启动器及 `orch-node` 的 SHA-256，自动创建独立 `build` 工作区。将目标进程显示的 8 位设备码输入面板，点击「授权设备」。只确认自己刚启动的进程；不要使用存有其他账号密钥的共享机器。即使清除了环境变量，审批通过的任务仍以该系统用户的权限运行。
3. 公网 NAccount 使用当前站点的 `/w/<workspace>`，设备主动请求 `/v1/cloud-joins`、`/v1/pairing/complete` 并连接 `/v1/nodes/ws`，不需要入站端口、浏览器会话或 Hub 管理密钥。`127.0.0.1` 仅本机联调。设备授权有效期 10 分钟，确认前关闭弹窗会尝试撤销。首个进程绑定随机凭据，其他进程不能接管；输错 3 次作废。配对码按工作区加密暂存，绑定设备 ID、环境及到期时间，确认后只交付一次，经 stdin 传给节点，不在浏览器、命令行或日志中显示。不能确认结果时先核对设备列表，不自动重放。
4. `POST /v1/builds` 的 `pair_cloud` 只签发配对信息。`GET /v1/builds` 的 `cloud_nodes` 依据已认证 WebSocket、首次及后续心跳、工作区、磁盘与槽位判断。只有 `joined=true` 才确认入池；`busy` 已入池但没有空槽。断线或心跳超过 90 秒不再可用。重新启动无需重复添加，永久退出请在设备管理移除。
5. 从设备详情新建任务，或在「新建任务 → 目标项目与调度选项」填写项目 ID（例如 `build`），点击「按资源选机」。选择器只考虑同项目、心跳新鲜、资源符合的直连设备，排除休眠、待唤醒和仅有快照的设备。按空闲槽比例、空闲 CPU、内存、磁盘打分，选中后固定设备，不在审批后自动换机。云端与 SSH 仍须审批，不接受额外环境变量、凭据租约、重试或跨机同步项目。若云环境无法运行节点，请使用人工交接；不将已登录、导入预设或历史回执计入直连设备。

### 三家账号的自动核验

在已取得临时计算授权的客户端执行 `node apps/orch-cli/compute/orch.cjs compute cloud`（已打包时为 `orch compute cloud`）。只读列出 `codex_cloud`、`antigravity_remote`、`muse_vm`，`devices: []` 表示当前授权下未见配对设备，不代表没有该厂商账号。不会唤醒、续费或派发。`joined` 同时要求 Hub 已确认连接、有效状态和 90 秒内的心跳；`role` 为节点声明的用途，不是厂商身份或评测验收。`rustProbeReady` 还要求有可用 Linux `build` 工作区、CPU、Rust 编译器、空闲容量和分发会话。

`rustProbeBlocker` 给出首个阻塞原因。`rustc_missing` 时，在对应 VM 的启动终端将已核验的 Rust 工具链 `bin` 目录加入 `PATH`，确认 `rustc --version`，再启动节点。`launcher_session` 表示没有可用的新版分发会话；`output_queue` 表示回传队列已满。控制面升级后，历史命令中的下载地址可能返回 404；请在原设备详情重新复制重连命令，不要替换摘要、重复配对或覆盖 `node.json`。

对于每个就绪的普通云节点，从仓库根目录执行下面的定向测试，每次仅发一份公开的 `main.rs`。先核对计划中的设备、环境、费用与源码，批准后才执行第二条；在 Orch 网页审批任务。该探针只验证编译和回收，不运行云端产生的二进制。保留任务号、实际节点、终态、退出码和产物摘要。只读盘点、排队、人工编译均不算成功。

```sh
node apps/orch-cli/compute/orch.cjs compute plan apps/orch-cli/compute/probe --pin <node_id>
node apps/orch-cli/compute/orch.cjs compute build apps/orch-cli/compute/probe --pin <node_id> --send --out <new-private-output-dir>
```

要运行 Forge 测试，使用[专用云评测机](FORGE_COMPUTE.md#专用云评测机)，不要把普通 `build` 工作区或双机永久授权改作云授权。

### 原设备恢复后的 Cargo 验收

先回到同一厂商会话。若前台进程仍在运行，不要再次安装或配对。用本机 `orch login` 的临时计算授权（无需额外的直连项目权限），在仓库根目录运行：

```sh
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整云节点ID>
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整云节点ID> --auto --out <本机私有输出目录>
```

第一条只读。核对站点、设备、估价、源码清单和命令后，把返回的 `approval` 仅注入第二条命令的 `ORCH_COMPUTE_APPROVAL`。第二条会等待同一设备的心跳时间推进，复核原计划和启动器会话，然后分发 `cargo-probe` 中的四个公开文件，提交并审批一次离线编译。不会唤醒、改派或自动重提。若结果不明，按 stderr 中的原编号查询；已有回传可用 `compute fetch` 复取，不要重跑编译。

成功时，`verified.json` 记录两次心跳、任务、源摘要、两份落盘目录和产物 SHA-256。验收会核对设备、退出码、x86_64 ELF 头和样例标记，并从原任务只读复取、逐字节比较，不执行二进制。新心跳只能证明当前在线；厂商休眠仍须有单独的暂停和恢复证据。`node .sba/tests/cloud-launch-smoke.mjs --verify-cloud` 在本地模拟 Antigravity 分组，覆盖待命、原机唤醒、临时 CLI 授权和上述流程，并与容器内产物比对，不访问厂商或生产账号。

**2026-12-31 生产观察（Antigravity）**：原 Cloud Conversation 明确显示 `This chat's environment is paused`，同一项目的原节点在 Orch 显示离线。仅在厂商页面点一次 `Resume environment`，恢复后原节点 ID 在计算池显示在线、可用，随后上报 0/4 槽占用。没有重装、重新配对或替换设备。这验证了厂商手动恢复后的自动重连，不代表 Orch 可以直接唤醒厂商虚拟机，也不证明环境回收后能保留原磁盘。

同日复验：仅授予临时云端计算权限，在原机分发 `cargo-probe`（4 文件，437 B），`cargo build --frozen … --release` 成功、退出码 0。原机 Cargo 1.100.0 的 445344 B 产物有两个硬链接，另一个是 `build/orch-cloud-probe/abcf1d5789ffd6e5/out/orch_cloud_probe`，没有 `deps/`。旧启动器上报失败，Hub 读取返回 `HTTP 422`，**不是编译失败，也不算下载成功**。已在隔离 Linux 复现并验证兼容修复；原机须使用修复后的启动器才能复验。失败登记到期后，若原设备、原文件和任务仍有效，可从原任务详情重新登记「后台回传」，不重新提交编译。

**同一任务回传复验（2026-12-31，北京时间）**：`task_s895d583d0a49a27b6d22376f08c53173` 的执行日志仅有一次 `Started`（`#464`），`#467` 为 Release 编译 0.78 秒，`#468` 为退出码 0。确认原设备 `4531ef` 的锁空闲、节点二进制与原产物摘要匹配，保留正式启动器 `6616f6c1b38bf6f42b8b6eb4707b8ceb7540e5593193fc953371c54e16d8bc43`，只在原云机以单独的 Cargo 修复副本 `f79195d9d0c0d5c80b45b2834b644fd68301069a4cd952c17202feffd3f669c5` 重连。计算池显示原 ID 在线可用、0/4 槽占用。16:14:04 从原任务重新登记后，产物中心显示可取回。未重新配对、编译或部署 Hub。正式分发的启动器未更新，使用原版重连命令仍可能出现旧问题。

16:37:58 和 16:38:00，生产 SDK 两次从原任务下载至不同目录。两份 `orch-cloud-probe` 均为 445344 B，逐字节一致，SHA-256 均为 `6ee6d35886d266e76fbd0bd5ddc571a90dc4cb993705cf49114bcf81189d2b28`，与云机原件一致。两次均核对了节点、任务、退出码、x86_64 ELF 头及探针标记，未运行二进制。两份事件日志（`#461–468`）SHA-256 均为 `daf3701564eb751a1e1301e3ac1346581c7cccd050dd44d7df6aef45dfd573a7`。本次为原任务复取，`verified.json` 记录下载校验，不含新编译或新心跳。临时计算授权撤销返回 `HTTP 200`、`revoked=true`。

复取后生产盘点：四台云设备均为 `build`、`offline`，没有专用云评测节点。Antigravity 原会话再次显示环境暂停；已回传的文件可在保留期内独立取回。Codex Cloud `e173ea` 和 Muse `319f72` 当时均无在线心跳，未向两台设备派发任务。环境目录可运行或历史人工编译成功不等于本次 Orch 直连验收通过。

### Codex Cloud 原会话重连记录（2026-12-31，北京时间）

原 `asenvcfg_base` 云会话与设备 `e173ea` 的历史启动记录匹配。17:27:59 通过桌面端向原会话发出一次限时重连请求，17:28:07 云会话明确表示无法独立核实跨会话来源对新版节点的运行授权。未执行 Bash、未访问网络、未修改设备状态；Orch 仍显示该设备离线。此处 `completed` 只表示会话已回复，不是节点启动成功。未验证原磁盘、Rust 工具链或 WSS，未派发编译。需设备所有者在原云会话直接确认后再继续，不自动重发、换环境或申请新配对。

### Codex Cloud 新会话独立编译（2026-12-31，北京时间）

17:40 在 ChatGPT 的 Codex 模式新建「云端 · 默认环境」会话，未关联业务仓库。核对云端命令记录和下载回执：`/workspace` 为 Linux x86_64，Python 3.12.14、GCC 14.2.0 可用，`rustc` 与 `cargo` 均返回 127。不能假定新会话继承原会话安装的 Rust。仅执行一次 `cc -O2 hello.c -o hello`，退出码 0。通过会话文件面板「打开选项菜单 → 另存为…」取回含源码、回执和产物的归档；本地静态核对 ELF64 x86-64 头、样例标记、15952 B 和 SHA-256 `acb3e4f1506ced214e8e92b03c77e37758bc568a7f4c3aa979b608cdbe64d360`，与云端一致，未运行产物。

云端一次匿名 HTTPS GET 取得正式启动器，`HTTP 200`、21373 B，SHA-256 `6616f6c1b38bf6f42b8b6eb4707b8ceb7540e5593193fc953371c54e16d8bc43` 与发布路径一致，未执行。仅验证新会话编译和厂商文件下载；未接管原设备、配对、验证 WSS 或经 Orch 自动派发和回传。

### Codex Cloud 新节点生产验收（2026-12-31，北京时间）

经用户在新云会话直接确认，在该会话的私有目录安装官方 Rust/Cargo 1.88.0 minimal，使用独立 `HOME`、`RUSTUP_HOME`、`CARGO_HOME`、`TMPDIR`，将实际工具链 `bin` 放在 `PATH` 最前。首次配对新设备 `616be9`，未恢复或替换旧设备 `e173ea`。使用上述正式启动器和节点包 `d95337ea8f85a240eb0523dc75a3300fce5a6b9d6356d82c62950cafcddef04b`，未部署 Hub。`compute cloud` 确认 `joined=true`、`status=ready`、`rustProbeReady=true`，心跳从 18:39:13.538 推进到 18:39:28.538。

本机 `verify-cloud.cjs` 对固定新设备审核计划，以临时计算授权一次分发 `cargo-probe` 四文件（437 B，源摘要 `0e6fc2011a3a919a2b309abf3ddbf36a2769e80e6469b241f7ebc0aa3c0d2ba1`）。生产任务 `task_s8997415ad3c6b3028d5e3a8f0ee5742d` 从创建至终态 2371 ms；`#470` 批准、`#471` 定向路由、`#472` 唯一一次启动、`#484` 离线 Release 构建 0.85 s、`#485` 退出码 0。仅有 `sum_squares` 的 `dead_code` 警告。

18:40:13、18:40:15 两次从同一任务取回，分别落盘。两份 x86-64 ELF 均为 425440 B、逐字节一致且含预期标记，SHA-256 均为 `9d8f72b1581c131b1e9c5dc41651c5679a8956f126785c6c5b8a91ca4866b0d7`，与云端原件相同。两份事件日志（`#469–485`）SHA-256 均为 `5692a2c6ec99218cbdcc062641e6623426cdbea05de3b45d87765d4e3bf2fbec`。未运行产物，已退出临时 CLI 授权并确认本机凭据清空。此轮 Cargo 使用 `release/deps` 硬链接；未验证新版 Cargo 的另一布局。首次启动和授权有人参与，验证的是在线节点的自动分发、审批、编译及回收，不是无人值守创建、唤醒云环境或业务仓库验收。

收尾时云端再次核对原件，15 分钟限时前台启动器由 `timeout` 结束（124，不是 Cargo 退出码），节点停止、设备锁释放，保留设备状态文件。最后一次 `ps` 观察到一个 `Z` 状态的已退出节点进程，尚待父进程回收。以后重连应回到同一云会话，恢复同一私有 `HOME` 和工具链，先核对状态文件、锁和实际运行状态，不能仅凭进程名认定节点仍在运行。

### Muse 原机生产验收（2026-12-31，北京时间）

**单文件 Rust 自动分发、编译、回传和复取通过；Muse 外联需逐次确认，不是无人值守常驻。** 以下仅针对原设备 `orch-cloud-muse_vm-319f723e3f0849e221e25e8965966625-secure-vm`，没有重新配对。

原「Muse Secure VM 云端编译测试」旁聊返回 `Linux x86_64`、`nproc=4`，原设备 `319f72` 的 `node.json` 仍为 0600 普通文件。对完整设备目录执行非阻塞独占 `flock` 返回 `DIR_LOCK_FREE`，当时未见锁占用；没有读取或迁移设备凭据。目录所在磁盘可用 151603 MiB，`/tmp` 只有 512 MiB。此前独立安装的 `rustc` 和 Cargo 均为 1.101.0，`cc` 和 `timeout` 可用。需在原 HOME 下把先前核验过的实际工具链 `bin` 加到本进程 PATH，不能从默认 PATH 推断 Rust 不存在。

原机旧缓存节点 SHA-256 为 `f71eb32ed858b0d4a59aa87b33d9e84d01d78df6f85aee9b07f3861dc91fabb1`。本机匿名核验生产公开包：启动器 `6616f6c1b38bf6f42b8b6eb4707b8ceb7540e5593193fc953371c54e16d8bc43`（21373 B）、节点 `d95337ea8f85a240eb0523dc75a3300fce5a6b9d6356d82c62950cafcddef04b`（7623088 B）均为 HTTP 200 且与路径摘要一致。免费计划检查时周已用 14%，额外已用 0%，不是单次账单；计划 `cents: null` 不代表报价为零。

初查无 CLI 授权，NAccount API Key 请求 HTTP 401 后停止该路径。用户重新登录并确认后，在原工作区授权临时云编译 CLI，未附加直连设备权限。原 VM 校验并运行上述正式启动器，按摘要加载新版节点，前台 `timeout -s INT -k 10 890`，只按次放行本次 `orch.yamiyu.com` 外联。生产端 `joined=true`、`ready`、`sync=2`，上报 `rustc`、`arch:x86_64`、CPU、空闲 4/4 槽、可用内存 403 MiB、磁盘 148 GiB。验收心跳 `1798717846558` → `1798717861560`（间隔 15002 ms）。

- 两次预检因控制轮询等待审批而未进入分发；输出目录未创建，原计划 `lookup` 为 HTTP 404。只读等待 `rustProbeReady` 后用同一批准指纹调用 CLI 的 `verifyCloud`。仅发送 51 B，`pin_local_only`，禁止断线重派，未发送业务仓库。
- 生产任务 `task_se1cf1304fd3c8d28f6908bd92053b7f0`：日志 486–491 包含审批、定向路由、唯一启动（489）和 `Process 'rustc' exited with code 0`。终态 `succeeded`，任务创建到更新 2498 ms，并非纯编译耗时。
- 原旁聊在未提供预期摘要的情况下返回 `build-ddf8a480ade6bafc702a19c70223231e`，4607112 B，SHA-256 `07c971a38e57068f3c64087b0c7d4f52d47024e978e5f646a3e6c662fcd7c4a0`。与两次独立下载一致；x86-64 ELF 和探针标记通过，未执行。两份事件日志均为 1175 B，SHA-256 `a9c39d5505959c30d0ccbd576e019955bd87d2c7ea4dfd5ac192d38dc6a9cd32`。
- 回收完成后拒绝多余外联，原旁聊返回 `END=1`（前台启动器，非编译退出码）、`DIR_LOCK_FREE`、`STATE_PRESENT`。生产复查 `offline`、无活动会话、活动任务 0、产物登记 1；已执行 `orch logout`，本机 `saved: false`。未启用永久放行、未验收长期保活或自动唤醒。

#### 复核方法

为避开正式启动器尚未覆盖的新版 Cargo 硬链接布局，可显式选择单文件 Rust 验收。只在临时 CLI 计算授权生效、原机 `rustProbeReady=true` 时使用。与 Cargo 验收相同，先审核只读计划，再仅为第二条注入该计划的 `ORCH_COMPUTE_APPROVAL`：

```sh
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整Muse节点ID> --rustc
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整Muse节点ID> --rustc --auto --out <新私有目录>
```

该模式只发 `probe/main.rs`（本次清单 51 B，摘要 `454a3f1d3f57e8b37ddc8cad1a5ab970efb5e2d660a1cc6013ec6847d96d1e66`），用 `rustc -O` 编译，不执行产物。除连续心跳、固定设备、退出码、ELF 和样例标记外，还要求两份下载及日志逐字节一致、日志中仅有一次原机启动。`verified.json` 的 `output` 是原机 `projects/build/` 下的文件名，需在原会话另核对原件大小及 SHA-256。不能用两次下载一致代替原件核验，也不能将此结果算作 Cargo 验收。未加 `--rustc` 仍为原 Cargo 流程，失败不自动切换。

实测 WSS 心跳仍推进时，HTTPS 控制轮询可能因 Muse 逐次审批而过期。验收后将只读等待纳入 Muse `--rustc --auto`：仅当原机已入池且 `ready`、阻塞为 `capacity_or_policy` 或 `launcher_session` 时，按 4 秒间隔等待，窗口 90 秒。不会代替平台审批、放宽容量限制、重试分发或重提任务。此内置等待及取消路径由本地夹具验证，未再次生产派发。

### 调度降级与原节点恢复

Agent 任务提交后只在同一工作区、原会话身份、节点能力和 90 秒内新鲜心跳均满足时自动派发；同一调度维护段内按节点任务槽位递增一次，发送失败保留原节点绑定，不重复编译、登记或审批。在线字段本身不等于可派发：过期心跳、断开的返回通道、容量为零和工作区/能力不匹配都会让任务停留在 `Queued`。

指定云节点冷休眠或离线且没有正式冷唤醒适配器时，任务状态仍为 `Queued`，状态摘要会明确写出原节点 ID、`automatic cold wake unavailable` 及对应的 Codex Cloud / Antigravity / Meta Muse 原会话恢复入口。不会改派到另一家云机、创建新环境或重放付费操作。原节点由所有者在同一厂商会话恢复后，必须重新通过认证连接、同一节点 ID、工作区、能力和连续新鲜心跳，Hub 才自动续接原任务；错误节点、旧心跳和无槽位心跳均被拒绝。取消后的任务保持 `Cancelled`，后续心跳不会复活；任务自身的执行超时仍由节点按 `timeout_secs` 终止。

这条路径只证明 Orchestrator 的热节点自动调度和原节点恢复续接，不证明三家供应商支持无人值守冷唤醒。冷唤醒能力仍以本节后方的只读审计为准。

### 资源与生命周期

`required_tags` 中保留 `orch:capacity:<最大 CPU 占用百分比>:<最小空闲 MiB>:<最小可用 GiB>:<最小空闲槽数>`（十进制整数）。例如 `orch:capacity:80:2048:5:1`。路由器在派发时重新检查，不是预留配额；不满足时不会把受限任务换到别的机器。普通标签仍按原规则匹配。

自动安装和重连命令带 `--managed`。Linux 启动器留在原终端，使用设备自身凭据轮询当前工作区的 `/v1/cloud-control`。旧进程须先使用新版命令启动一次。休眠仅在无活跃任务时受理，节点收到 SIGINT 后排空并退出。前台启动器继续待命，面板「唤醒」只重启原节点，不重新配对。待命上限是 Orch 本地策略（Codex 30、Antigravity 60、Muse 15 分钟），不是厂商保证，期间可能计费。关闭终端或环境回收会终止待命。45 秒未收到控制心跳即不再显示可热唤醒；不从超时推断回收或授权失效。可在离线详情中手动标记已核实的原因。

### 三家统一的 CLI 生命周期（2026-12-31，本地回环验收）

**热唤醒不是厂商开机。** `codex_cloud`、`antigravity_remote`、`muse_vm` 使用同一流程。原 VM 内的托管启动器必须仍在轮询；休眠只排空并退出 `orch-node`，不关闭 VM、不保证停止计费。上面的生产编译记录不是生产热唤醒证明。以下命令须使用包含此改动的 Worker、网页和 CLI。

1. 在个人工作区核对完整 `build` 云设备 ID。普通 `orch login` 不含生命周期权限。先退出旧 CLI 授权，再用 `orch login <HTTPS源> --lifecycle <完整ID>`，将完整 `life.` 码粘贴至「设置 → CLI / 应用授权」。核对工作区、挑战码尾和设备 ID，不能同时勾选附加直连权限。除标准计算权限外只增加该 ID 的 `warm` 和 `sleep`，不含冷启动、重新配对或管理其他节点。有效期仍不超过一小时，退出网页或 `orch logout` 后失效。
2. `orch compute cloud` 只读。`lifecycle.state` 区别于设备 `status`：节点离线但启动器在轮询才是 `standby`；`waking`、`draining`、`connecting`、`recovering` 应等原操作完成。`control_lost` 先核实原终端和外联审批，尤其是 Muse。`offline` 查看 `next`：`reconnect_original` 需回原会话，`confirm_resume` 仅表示有私有恢复服务可由所有者确认；`reauth` 和 `reclaimed` 分别走重新授权和设备恢复。`standbyLimitMinutes` 是策略上限，不是剩余时间。
3. 可单独 `orch compute sleep --pin <完整ID>` 或 `orch compute warm --pin <完整ID>`。已达目标时不重复发送。下例直接在已连接或待命设备上按需编译，`plan` 不唤醒、不分发。两次命令须使用相同参数；在确认计划后才将其 `approval` 注入本次 `ORCH_COMPUTE_APPROVAL`。

```sh
orch compute plan <源码目录> --pin <完整ID> --wake --sleep-after --release
orch compute build <源码目录> --pin <完整ID> --wake --sleep-after --release --auto --out <新私有输出目录>
```

- `--wake` 只对待命原机发一次热唤醒。授权指纹绑定两项开关、原启动器会话、设备、源码、命令和估价。等待同一启动器、已认证连接和更新的心跳，再核对实时资源、预算和计划，才发送源码。不会因失联改派、恢复厂商 VM 或重放控制请求。`--send` 仍需网页审批编译。
- `--sleep-after` 明确要求本次成功回收后休眠指定设备，即使构建前就在线。Hub 在收请求和交付意图时都检查未结束任务、待收工程及未完成的产物。任一存在则不休眠。控制状态确认窗口 45 秒；响应丢失先用 `compute cloud` 核对，不重复提交。
- `report.json` 记录编译与回传；启用自动休眠时另存 `lifecycle.json`。若编译或下载未确认，跳过休眠，先查原任务；若成功回收但休眠未确认，CLI 退出码为 `2`，不要重编。客户端中断不会安排无人值守的后续休眠，需核对原机。待命时可 `compute fetch` 复取已回传文件，不唤醒节点。
- `--sleep-after` 的后台续收由同一原构建目录中的 `finish.sqlite` 接管。`orch compute finish <原构建目录>` 只启动受限 supervisor：以原任务、工作区、节点、会话摘要和授权摘要绑定，使用过期租约和 SQLite 互斥接手退出/崩溃的 CLI；竞争进程不会重复取回。产物与事件日志先按 SHA-256 校验，再持久化一次休眠意图。控制回执丢失时只读状态，不重提交、审批、登记或休眠；会话轮换、授权失效、产物不完整和期限到达进入阻塞/过期状态。`finish-worker.test.cjs` 已在本地回环夹具中实际杀掉 CLI、竞争 worker，模拟网络中断和丢失休眠回执，验证一次 rustc、一次产物回传、一次休眠请求、二次 CLI 状态读回；不代表供应商冷唤醒或无人值守 VM 回收。

首轮本地运行 `node .sba/tests/cloud-launch-smoke.mjs --lifecycle`：三个模拟分组分别使用本地 Worker、合成账号和独立 Linux 容器，执行真实授权交换、休眠、只读计划、自动热唤醒、定向 rustc、回传、自动休眠和离线复取，3/3 通过。普通授权、错节点、旧启动器会话、厂商冷启动及待审批时休眠均被拒绝。三份 ELF 各 4508112 B，均与各自容器原件一致，SHA-256 `0477228d535c08716bab766f266c746fbcdea806b42c238ac2d2eaa3095eb3b0`。未部署 Hub、未调用厂商服务；测试用相同工具链，不能推断三家真实产物相同。

#### 从待命开始的严格验收

仓库验收工具 `verify-cloud.cjs --lifecycle` 只接受已待命的原节点。先按上文完成单设备授权；若原机在线，核实空闲后单独执行 `orch compute sleep --pin <完整ID>`，再以 `orch compute cloud` 确认 `standby` 和 `next: warm`。不要为测试停止别人的任务。Codex Cloud、Antigravity 使用下列 Cargo 探针；Muse 两条命令都加 `--rustc`。只在审阅第一条返回的设备、费用、文件、命令和生命周期选项后，把该计划的 `approval` 作为 `ORCH_COMPUTE_APPROVAL` 注入第二条进程。

```sh
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整ID> --lifecycle
node apps/orch-cli/compute/verify-cloud.cjs --pin <完整ID> --lifecycle --auto --out <新私有目录>
```

计划只读，严格待命条件也绑定进审批指纹。执行时若已被其他操作唤醒则停止，不发送源码。必须观察到本次唤醒、新的连续心跳、一次原机启动、成功编译和回传，以及自动休眠后复取前后原启动器均在待命，才写入 `verified.json`。两次 ELF 和事件日志分别逐字节比对。另在原机 `projects/build/` 下按回执 `output` 核对大小和 SHA-256，不运行下载的文件。未取得验收回执时先查原任务编号、`report.json` 和 `lifecycle.json`，不可重新编译来补证。验收结束退出临时授权，按实际情况确认原启动器是否还在待命。

2026-12-31 严格复验：上述回环脚本现调用同一验收工具，先用既有 Linux 节点通过，再用 `rust:1.98.0-bookworm` 断网、锁定依赖重建当前源码的 `orch-node`（7,630,168 B，SHA-256 `778cc326f9b6cb7e2c3b350bf4e071d3a2615f31a5840e3aa83145097db7745e`），再次 3/3 通过。模拟 Codex Cloud、Antigravity 的离线 Cargo release 各 458,416 B，SHA-256 `6d8bb0128b912a3e02f6cc44882056b5c2d6a4464b6c0bd6d9692b4b26f0b95a`；模拟 Muse 的单文件 rustc 为 4,508,112 B，摘要同首轮。每组各一次唤醒、分发、提交、登记、审批及回收后休眠；两次下载与容器原件一致。未测试厂商开机、长期驻留或专用评测。

2026-12-31 生产只读预检：正式域名及 Worker 别名均返回 `status: ok`，`releaseId` 为 `a6fb1dd7ccfc57cb92fc252573054637d458995dac6958d2e2b4029d6effd494`，与 `0.5.5` / `cdc9e7c9f283507d974d9e1cd08eacb419f3aaaa` 的原实例配置复算一致。正式首页 SHA-256 与该提交相同，不含新版授权。生产需先通过 SpringBok 原实例 `update` 和独立 `verify`，不使用首发或修复动作。

#### 0.5.6 生产发布核验（2026-12-31，北京时间）

SpringBok 对原实例执行 `update`，版本 `0.5.5` → `0.5.6`，源码 `aa82ac394aff2e540e9ceb944ad20eedd364f07d`。任务 `dc-92482c9cd98940c1bf59ac1cb9af59f2` 的认证回执为 `succeeded`，7/7 项通过，含备份与数据保留。独立 `verify` 任务 `dc-b70ef393842f4f4c86e44b642cac6060` 绑定本次更新，5/5 项通过，含 MCP 鉴权和浏览器入口检查。复查原配置和登记资源未变化，部署通道已释放。

正式域名和 Worker 别名的 `/v1/health` 均为 `ok`，`releaseId` 与原配置及新提交复算一致：`1fb0bdef41822d23c081925686cbf845efa9331e566656dbc34704e07d3a165d`。正式首页（349849 B）和启动器（22735 B）与该提交的 SHA-256 分别一致：`8eaeb83009efadf459231ba392d0d272c1c832309a69f140af417c3ddf7b4c06`、`4cf50d84ad0fce6636c164eb03f76c307046a1be689b56ab8329f6c835cf6dc5`。旧的启动器地址不再作为重连依据。该结果只证明控制面发布成功，不证明三台原机已待命或热唤醒通过。此时本机没有临时 CLI 授权，网页会话已过期，未执行生产唤醒或新编译。

### 按需选机与唤醒

- 「计算单元池 → 设备详情 → 调度估值」可填写参考单价（美分/小时）和剩余额度（分钟）。留空代表未知，0 是有效值。这是账号内手动估值，不是厂商账单，不自动扣减，也不是费用保证。
- 「新建任务 → 目标项目与调度选项」填写项目 ID，未指定设备时可勾选「提交时按资源选机」。有单价上限时排除未知价；低价优先时已知价在前，同价按负载排序。已知剩余分钟不足任务超时上限时不选。只影响网页选机，不改变 API 路由规则或已提交任务。
- 「资源不足时排队」先找可立即执行的设备，否则在符合项目、标签、最大槽位和估值的已配对设备中选择一个等待。指定设备可等待非云端离线节点或云端待命节点，未指定时不会选择离线节点。队列固定到选中的设备，不会自动创建虚拟机或付费唤醒；设备一直不可用时请取消任务。云端和 SSH 仍先审批。Hub 在首个有效心跳、资源改善、任务结束时重新匹配，未达到容量要求的任务继续等待。
- 「允许按需唤醒」先查在线候选，再从待命设备中择一，最多等待 45 秒。指定设备时不改派；只有明确指定且已配置私有恢复服务的离线设备才会弹出可能计费的恢复确认，最多等待 120 秒。平台回执不能代替原设备上线和资源复查。离开页面或改动草稿会停止本次提交，不会撤回已经发出的唤醒。
- 启动器默认每 8 秒轮询，控制连接中断或 5xx 时按 2、4、8 秒恢复轮询，429 后等待 30 秒。401/403 终止，不重放编译或付费恢复。不能阻止厂商回收环境，也不会伪造任务延长会话。

### 分发非敏感工程

1. 在云端直连设备详情新建任务，指定 `build` 工作区。原终端需要运行新版 `--managed` 启动器。选择目录并点击「分发工程并填入命令」，先核对设备和每个文件名，再确认。确认会把文件传给当前工作区及该设备，**不需要等执行审批**；仅发送自己有权分发且不含密钥、个人信息的源码。编译仍须另行审批。
2. 网页 `sync=2` 每次最多 512 个文件、8 MiB；旧版仍为 64 个文件、256 KiB。支持 UTF-8 的 `.rs`、`.c`、`.cpp`、`.h`、`.hpp`、`Cargo.toml`、`Cargo.lock`。路径最多 180 个 ASCII 字符、8 层子目录，目录仅字母、数字、下划线或短横线。隐藏目录、`target`、`node_modules` 和其他格式不发送，遗漏的资源不会自动补齐。
3. 网页按文件切成 128 KiB 块，按 SHA-256 去重。上传中断可重新选择目录并确认，补传当前设备会话缺失的块；启动器连接中断会在同一进程内复用已校验块。每工作区 Hub 缓存总计最多 12288 块、2 GiB 原始内容，其中不超过 128 KiB 的块合计最多 6144 块、512 MiB，SQLite 内联最多 64 MiB。普通块及清单默认有效 5 分钟，切换启动器会话或恢复凭据时清除访问记录。每台一份待收工程，每工作区最多四份；回执后清除队列清单和旧版内联源码。设备独立校验 SHA-256 和 UTF-8，在 `build/orch-src-<摘要>` 原子发布，命中缓存时复查文件集与内容。设备保留至多 16 份快照，不自动覆盖或删除；编译缓存和产物另占磁盘。移除草稿中的工程不会清理设备文件。
4. Cargo 需要根目录的 `Cargo.lock`，模板用 `cargo build --frozen`，支持已分发的路径依赖和节点已缓存的依赖，不联网补包；依赖清单与锁文件相同时复用目标目录。无 Cargo 清单时生成 `rustc`（按快照复用增量目录）或 C/C++ 命令，提交前检查入口、参数和输出名。不会自动同步整仓、执行下载的程序或把 Cargo 的整个 `target` 目录回传。

### 独立 SDK 与 CLI（Node 22）

在仓库内运行 `node apps/orch-cli/compute/orch.cjs --help`。用 `node apps/orch-cli/compute/pack.mjs <新目录>` 导出无第三方依赖的私有包，在该目录执行 `npm pack --offline --ignore-scripts`；安装到调用方项目后使用 `orch`（不是 Rust `orch-cli`）。不需要全局安装或发布 npm。

运行 `orch login <HTTPS源>`，只将自己终端刚生成的授权码填入同一站点「设置 → CLI 授权」，核对工作区、码尾和权限后确认。授权码有效 5 分钟，只有持有原始随机证明的 CLI 能领取一次。令牌最长 1 小时，且不超过网页会话有效期；退出对应网页会话即失效。`orch logout` 撤销 CLI 访问并清除本机凭据。Windows 使用当前用户 DPAPI，Unix 使用私有目录和 0600 文件。仅回环测试允许 `http://127.0.0.1:端口`。
默认授权仍随网页登录失效，最长 1 小时。新版 Hub（不含线上 0.5.6）支持 `orch login <HTTPS源> --renew-for 1d|7d|30d`；须逐次确认准确期限。只授权当前工作区的标准 `compute`，不得附加直连、设备生命周期或账户管理权限。**网页登录自然到期后仍可计算，但不延长网页访问权**。原登录记录的闹钟清除身份数据，仅保留工作区和撤销期限；浏览器保留 HttpOnly 标识，用于主动退出或替换此登录时一并撤销。`orch logout` 先撤销该 CLI 授权再清除本机凭据。清除浏览器 Cookie 不是服务端撤销。

初始挑战仅可兑换一次。续授权凭据保存在本机 DPAPI / 0600 vault。访问令牌各自最长 1 小时，服务器串行刷新，最多保留 8 个并发凭据，最后一次只发至授权截止。CLI 按需续发，常驻调度器也会在请求前检查剩余时间，合并并发刷新；不重放失败的业务请求。续授权到期、主动退出、撤销或身份变化时停止，不以旧凭据申请新授权。可用 `node .sba/tests/compute-renewal-smoke.mjs` 在已构建 Worker 和 Linux 节点的本机运行隔离 `workerd` 联测，不访问厂商。

默认可读取云端计算节点、有效回传及关联日志，分发源码，提交并批准**该授权新建的托管编译任务**，不能管理设备、恢复凭据或审批其他任务。编译可执行代码并产生费用，只在受信任终端授权。可选「附加直连设备与项目列表、待审批 Cargo 构建」不授予已有工作区的自动审批。SDK 也支持由现有认证客户端注入 `createClient({origin,workspace,request,signal})`：`request(path,body)` 无 body 为 GET，否则为 JSON POST，非成功抛错。旧的受信任会话提供方仍可注入 `ORCH_COMPUTE_SESSION`（`origin`、`workspace`、`session`），该方式使用所有者权限，不与 `orch login` 混用，不要复制网页 Cookie 或在日志中写入凭据。

```text
orch compute plan ./MyProject --release --arch x86_64
orch compute build ./MyProject --release --arch x86_64 --auto
orch compute build ./MyWorkspace --packages frontend,backend --release --send
orch compute fetch <task_id> [<task_id> ...] --out ./verified
orch compute finish <原构建目录> --out ./verified
orch compute workspace <project_id> --pin <node_id> --release
orch compute workspace <project_id> --pin <node_id> --release --send
orch logout
```

- `plan` 只读取设备、文件及配置，不上传。核对文件列表、源摘要、设备、价格和命令后，显式将该次 `approval` 作为 `ORCH_COMPUTE_APPROVAL` 注入 `--auto`。它是客户端计划指纹，不是服务端权限。30 分钟内仅匹配同一站点、工作区、目录、内容、选中设备及启动器会话、估值、预算、提交编号和命令。不要让不受信任项目自行签发审批。`--send` 直接分发非敏感文件，等候网页人工审批。两种路径均先登记产物，服务端仍强制审批；批量审批不是原子操作。任务可能已启动时不要重提，先按 stderr 的编号核对。
- `build` 支持 Rust、C/C++ 和离线 Cargo；简单 Cargo 默认用根包同名二进制，显式 `--bin` 可覆盖。`--packages` 指定 1–4 个各含同名二进制的不同 Cargo 包，每包一台设备。CLI 只选已连接、具备新版启动器和对应工具链标签的云端 `build` 工作区。`--budget` 为每台每小时估算美分上限，非账单硬限。`--gpu` 要求 Linux 可见计算设备标签，不保证驱动或 CUDA 可用。通用 `planCompute` 可对直连节点传 `os`、`tags`（如 `arch:x86_64`、`cpu`、`gpu`、`rustc`、`cc`、`cxx`）；现有托管安装包仅支持 Linux x86_64，不能将 Windows 选机能力当作已验证跨系统分发。
- CLI 限 512 文件。超过 8 MiB 需 `extended` 启动器和 `SNAPSHOT_BUCKET`，至少 64 KiB 的块写入 `orch-staging/compute/<工作区>/<设备>/<会话>/<哈希>`，其余内联。访问记录和待收清单默认 30 分钟，R2 对象遵循原有一天暂存生命周期，非立即删除。设备仅能读取自己待收清单内的块。
- CLI 在 128 MiB 以内用 128 KiB 块，超过后需 `stream` 启动器和分发前至少 3 GiB 可用磁盘，按 256 KiB 切块，最多 1 GiB 展开内容。首次扫描按块校验 UTF-8，上传前只重读缺失块并比对哈希。Linux 启动器用临时文件缓存已验证块，断线后同进程可续传，重启后不能恢复临时缓存。块配额、网络耗时、文件系统空间或授权到期仍可能提前中止；已取得任务号后不要重复提交。
- `workspace` / `workspaceBuild` 共用选机和固定设备策略。仅针对已直连、在线且声明目标项目的设备（含 Loom、orch、SSH 配对以及云端），无 `--send` 只预览，`--send` 提交 `cargo build --frozen` 并返回网页审批链接。不会分发文件、自动审批或收取产物；目标项目须已有源码、锁文件和工具链。目录快照不能代替直连。
- 网页「产物中心」汇总工作区有效回传，下载时重新核对元数据和 SHA-256。下方计算历史按创建时间分页，支持任务名、编号和项目搜索，展示设备、退出码、含审批和排队的耗时并链接任务日志。耗时和字节数不等同于计费、CPU 或内存用量。
- 默认输出 `orch-artifacts/<提交编号>/report.json`，包含各任务编号、设备、退出码、从创建至终态的毫秒数（含审批和排队）、上传字节数、产物字节数及 SHA-256。每项另存最后 64 条事件及校验通过的 `.bin`，不覆盖、不执行。客户端等待最多 20 分钟，超时不取消服务端任务。`fetch` 可在有效期内按 1–8 个 SDK 任务编号另存结果，不重提或审批。`ok:false` 时检查逐项记录，进程返回非零。
- `--sleep-after` 构建在确认原任务审批后写入续收记录；结果侧遇到短暂网络错误时，只重试该次读取一次。若仍未取回，且回传未过期，可用同一工作区、具有该节点生命周期权限的 CLI 执行 `finish`。传入原构建目录（不要复制目录再续收），只读回原任务、产物和日志并保存到新目录；全部通过后，才尝试让原启动器待命。原启动器会话变化时不发送休眠；原目录只允许一次休眠请求，回执不明时只读回确认，不重复提交、审批、登记回传或休眠。
- 验证：`node --test apps/orch-cli/compute/*.test.cjs`；`node .sba/tests/cloud-launch-smoke.mjs --compute` 单独使用回环 Worker、模拟账号、本地 R2 和两个 Linux 容器，运行导出的 CLI，验证大工程去重、双机 Cargo、产物取回与只读复取。与六次产物回传的恢复测试分开，保持每个工作区 8 条有效回传上限。

### 并行编译与通用计算

- 「新建任务 → 运行命令」可选 Cargo 编译、Cargo 测试、Python 工作区脚本或自定义命令。参数每行一项，不自动拼接 shell。Python 模板使用设备工作区内已有的 `main.py`，工程分发不包含 `.py`。直接运行命令前须确认程序、依赖和所需文件已在目标工作区。
- 选择云端 `build` 工程，填写标题、目录和 2–4 个不同的 Cargo 工作区包名，点击「分发并创建并行工作流」。每包独占一个不同的在线新版启动器；指定设备时作为首包目标。确认对照表后分发同一快照，全部设备校验通过且会话复查成功才提交一个工作流。部分分发成功时，已经发送的文件可能保留，但不会创建部分任务。每个步骤独立审批和跟踪，执行 `cargo build` 或 `cargo test`，附加 `--frozen --package <包名>`；不会自动切分单个 crate 或跨设备链接。回执不明时仅核对原提交编号，不要另建工作流。
- Node 项目可复用 `apps/web/src/compute-plan.cjs` 的 `planCompute`。以下 `request` 代表调用方已有的、绑定同一账号和 Hub 的认证 JSON 客户端；`key` 是调用方在首次提交前持久化的 32 位小写十六进制随机编号。只传直接注册的节点；服务商手工交接、Loom 目录快照不等于可执行命令的节点。没有托管启动器接口时可省略 `control`，此时未知单价不会满足预算上限。

```js
const {planCompute} = require('./apps/web/src/compute-plan.cjs');
const nodes = await request('/v1/nodes');
const {cloud_nodes: cloud} = await request('/v1/builds');
const control = await request('/v1/cloud-control', {method:'POST', body:{action:'status'}});
const task = planCompute({nodes, cloud, control},
  {project:'build', tags:['rust'], values:[85, 1024, 2, 1], wait:true},
  {title:'工具链检查', command:'rustc', args:['--version']});
await request('/v1/task-submissions', {method:'POST', body:{action:'submit', key, task}});
```

`values` 依次是 CPU 占用上限（%）、空闲内存下限（MiB）、可用磁盘下限（GiB）、空闲槽位下限。返回的是待审批请求，不是执行结果。提交结果不确定时向同一路径发送 `{action:'lookup',key}`，不要重新选机换号提交。

### 离线设备恢复

1. 原终端还在时优先使用「复制重连命令」。原环境已回收时，等控制心跳过期，在「计算单元池」选择原单元的「恢复设备」。只有当前工作区所有者可以发起恢复；在线、待命、唤醒中、存在设备会话或未结束的关联任务时不允许替换。
2. 可保存服务商的原会话链接。仅接受对应站点的已知会话路径；Antigravity 必须匹配项目 ID。链接只是书签，不代表授权。进入对应的隔离 Linux 环境运行 Bash；也可展开启动指令。CLI 可能新建付费任务，不保证复用原 VM；不要在已关联敏感仓库或无法查看实时输出的环境中提交，不要同时启动两种方式。
   - Antigravity：优先返回原云会话。项目链接只定位项目，不恢复原 VM；同项目的新会话也可能是独立环境。`agy --remote-agent --project '<ID>'` 只打开交互式远程项目。用 `/projects` 核对 ID；若提示 `Project Not Found`、回退默认项目或显示本机 `Local Checkout`，立即停止。仅在匹配的云端 Terminal 运行单独复制的 Bash。实测 `agy` 1.6.6 拒绝远端 `-p`：`error: --remote-agent does not support --print yet`。
   - Codex Cloud：已有设备先用「详情 → 复制 Codex 原会话指令」，不要先申请替换。核对原云端线程、账号、用量和隔离环境；未保存会话链接时，在同一个 Bash 里先设置 `ORCH_CODEX_THREAD='<原云端线程 UUID>'`。该值不是环境 ID、设备 ID 或本机线程 ID。已保存链接时核对指令中的 UUID。用 `codex exec --cloud resume --help` 确认当前客户端支持后执行复制的指令，按原线程续接一次，可能消耗额度。旧 CLI 不支持时改用原云会话内的 Bash 命令，不自动回退到新建任务的 `codex cloud exec --env`。原状态缺失时停止；确认原环境已回收且获准替换后，才在「恢复设备」中使用带恢复标识的指令。续接线程不保证保留 VM 或临时目录。
   - Muse：将指令交给原会话。
3. 存在原设备状态时启动器直接重连。新环境没有 `node.json` 时，由新进程生成凭据，控制面只保存摘要。核对该终端显示的 8 位恢复码后选择「授权新环境」。有效期 10 分钟，输错三次作废；刷新后可「继续恢复」，不会延长有效期或再次创建任务。未授权时关闭弹窗会尝试撤销。原设备先恢复控制心跳会取消替换。
4. 授权不等于上线。新进程领取时再次核对原设备状态和任务，成功后原凭据立即失效，保留原单元 ID，不迁移原磁盘、源码、工具链或未完成的产物回传。须等认证连接、工作区与心跳通过后再派发任务。若领取后连接中断，先检查原终端和设备状态，切勿复制凭据文件或自动重放付费任务。

无人值守冷唤醒是独立的可选部署能力。管理员可给 Worker 绑定专用私有服务 `ORCH_CODEX_RESUME`、`ORCH_ANTIGRAVITY_RESUME`、`ORCH_MUSE_RESUME`。**默认没有绑定，不代表厂商提供公开启动 API。** 服务仅接收 `POST /v1/resume`、`Idempotency-Key`、JSON `{workspace,node_id,provider,environment|project|vm}`，必须按工作区与节点 ID 校验其预登记的目标，在自己受信的凭据域中完成原环境恢复，不能仅凭项目名或环境标签选择账号。禁止转发浏览器会话、节点令牌或任意命令。202/204 仅表示受理，401/403 表示需重新授权，410 表示已回收。结果不确定不自动重试，120 秒内防重复。只有实际节点再次通过 WS 与心跳检查才算在线。

#### 供应商冷唤醒能力审计（2026-12-31）

当前 `apps/orch-cli/compute/cold-wake.cjs` 的只读能力结果为三个供应商均 `status: manual_required`、`adapter: null`。这不是模拟成功，也不把热节点 `warm` 当冷唤醒：

- **Codex Cloud：** 官方能力是 Cloud task / environment 的继续执行和恢复；本机 `codex 0.155.1` 的 `codex cloud` 只有 `exec`、`status`、`list`、`apply`、`diff`，`codex exec resume` 是本地会话续接，不是 Orchestrator 节点或 VM 的电源 API。没有已核实的、可供本 Worker 直接调用的官方 node wake 入口，因此保持人工恢复。
- **Antigravity Remote Agent：** 官方 CLI 支持 `--remote-agent` 与 `--conversation` / `--resume`，官方 Remote Agents 页面也说明远端环境可被重新 warm up；但当前节点绑定只保存项目/设备身份，没有可验证的原 `conversation_id`、原 `orch-node` 进程或磁盘保持证明。恢复会话不等于恢复同一编译节点，所以仍是人工确认后重连，不自动调用。
- **Meta Muse Secure VM（不是 Manus）：** 官方材料描述 Secure VM 的持久性和 Muse Network 连接唤醒，但没有公开给外部 Orchestrator worker 的 VM wake/resume API 或 CLI 合同。现有生产证据只是原 Muse 会话内启动节点后完成编译回传；不证明可无人值守冷唤醒，继续保持人工交接。

`apps/orch-cf-worker/account/cloud-providers.mjs` 中的 `ORCH_*_RESUME` 只是可选的、工作区管理员自建的受限私有适配器；当前进程未绑定这三项服务。它们只接受预登记的 `{workspace,node_id,provider,target}` 和一次性 `Idempotency-Key`，不能把私有适配器当作供应商官方支持。没有绑定时，生命周期状态保留 `reconnect_original` / `confirm_resume` 等人工恢复路径；不会自动创建新环境、重复编译或扩大授权。

#### 冷启动与原机重连验收（2027-01-01）

`orch compute cloud` 按设备返回 `recovery`：`manual_required` 为人工恢复，`hub_owner` 为 Hub 所有者可请求已绑定服务，`private_adapter` 为调用 SDK 的受信程序已注入匹配的驱动，专用评测节点为 `unsupported`。它们描述恢复入口，不表示机器已经启动。组级 `coldWake` 仍只报告内置厂商能力。

原设备必须是已托管的 `build` 节点，控制端和 WS 都离线、没有待回传产物。若仅需见证人工恢复，先执行 `orch compute watch-reconnect --pin <完整ID>`，看到 `offline` 后在原环境恢复。该命令仅查状态，不发电源命令；120 秒内须有同设备、同一活动启动器的两次递增心跳和可用资源。握手时的零容量时间戳不计入。`vendor: null` **只证明重连**，不能作为厂商启动凭证。已在线、待命、待重新授权或已回收时不走这条路径。

仅在运维程序已有受信厂商接口时，才使用 `createClient(transport,{coldAdapter})`。这不是让项目指定 URL 或执行脚本的插件入口，也不扩展单设备 `life.` 授权。驱动必须预登记 `origin`、`workspace`、`provider`、`node_id`、`instance`，在自身凭据域中核实原机绑定，遵守传入的取消信号，并实现：

- `inspect(target, signal)` 返回 `{instance,state,revision,operation,startCents}`。启动前须为 `stopped` 或 `paused`，不能把 Hub 离线猜成停机。版本应标识实例启动代次，不能使用随轮询变化的时间戳。
- `start(target,{state,revision,startCents,idempotencyKey,signal})` 在厂商侧按旧状态、版本和报价做条件启动、持久去重，返回 `{accepted:true,instance,operation}`。仅有 HTTP 202、会话 ID 或环境名不够。驱动需保证操作号属于本次请求，不得自动创建替代实例。
- 先只读 `plan = await client.coldStart(pin)`，审阅设备、实例摘要、估价、剩余时间和实际费用后，再显式 `await client.coldStart(pin,{approval:plan.approval})`。计划 5 分钟有效，估价不是账单。启动只发一次；不明确时按原操作查询，不重新发起。进程内去重不能代替驱动跨进程去重。
- 只有原设备恢复且读回同一实例、本次操作、`running` 和新版本，才会返回 `vendor` 证据。保留厂商控制面记录对照实例、操作与前后版本摘要；回执本身不证明驱动来源。再按「从待命开始的严格验收」验证编译，核对 `launcherHash` 与 `verified.json` 中 `lifecycle.launcherHash` 一致。两步之间若更换启动器，不合并为同一轮验收。

##### 运维预授权与无人值守入口

**仅限已接入可信电源控制面的原机。** 下面的命令可由调度器调用，无须每轮人工核准；它不会从 `build --wake` 隐式触发，不批准构建，不自动配对，不启用后台常驻。原实例须已配置合规的启动器恢复机制、持久设备身份和 Hub 外联权限。厂商没有相应能力时，不能靠下发令牌补齐。

```text
orch compute cold-start --pin <完整ID>           # 只读预检
orch compute cold-start --pin <完整ID> --auto    # 按授权重新核对并尝试启动一次
orch compute cold-start --pin <完整ID> --status  # 只查厂商，observedOnly 不证明重连
```

1. 在受信运维端将 `apps/orch-cli/compute/cold-service.cjs` 的 `createColdService(policy, driver)` 作为专用 Node HTTPS 服务的请求处理函数。`driver` 实现上面的两个方法，使用服务端保管的厂商凭据。**本仓库没有这三家生产电源驱动**。客户端只访问该服务的 `POST /v1/cold/inspect`、`POST /v1/cold/start`，不接受重定向。这不是 Worker 的 `/v1/resume` 协议；后者的受理状态不构成启动证明。
2. 运维端固定目标 `{origin, workspace, provider, node_id, instance}`（Hub 规范源、工作区、供应商、完整设备 ID、真实实例 ID）。为单个目标生成独立令牌：`orch_cold_` 加 32 个随机字节的无填充 base64url。`policy` 除目标字段外还需 `tokenHash`（整个令牌的 SHA-256 小写十六进制）、`expires`（Unix 毫秒）、`maxStartCents`（单次启动上限，非整机运行账单）、`maxStarts`（1–100）、`journal`（预建、私有、非链接、持久本地绝对目录，Windows 限 C:）。停机报价未知时拒绝自动启动；零只用于确认无启动费的场景。
3. 调度器须有有效 Hub 计算身份。另从密钥管理器向**本次进程**注入 `ORCH_COLD_GRANT` JSON：上述五个目标字段及 `version: 1`、`endpoint`（独立 HTTPS 源，不含路径）、`token`、`expires`、`maxStartCents`。仅当 Hub 也在本地预览时允许 `http://127.0.0.1:<端口>`。不要将令牌写进命令行、项目、日志或节点。Hub 的 `life.` 授权不含电源权限；若使用该授权，必须同机。启动时授权须剩余超过 120 秒。
4. 服务端重新查询原实例并校验报价，调用厂商前独占登记额度和启动代次。多进程与换令牌必须复用同一台主机的同一目录，不能给每个副本各配一个目录。失败或崩溃可消耗额度，不自动退回；不要清日志重放。日志只存摘要，不能代替厂商本身的条件操作和幂等保证。结果不明时仅用 `--status` 并核对厂商记录，不要重跑 `--auto`。只有命令成功且有匹配的 `vendor` 证据和两次有效心跳，才可继续原机编译。

##### 隔离实测（2027-01-01）

隔离复现：`node .sba/tests/cloud-launch-smoke.mjs --cold-lifecycle`。使用本地 Worker、合成账号和可保留状态的 Docker 容器，停止原容器、等待控制过期，再通过独立 CLI 进程、真实回环 HTTP 服务与测试驱动预检、`--auto` 按原 ID 启动一次、`--status` 只读对照操作摘要。核对新启动器后执行严格热唤醒与原件比对。原 `--lifecycle` 另保留只读 HOME 和 CONNECT 代理场景。两种测试均不接入厂商。

本地 `--cold-lifecycle` 复验 3/3 通过。下表心跳为容器重启后、进入热唤醒测试前的 Hub 接收时间（Unix 毫秒），不是厂商时间。每组仅启动一次编译，休眠后复取的 ELF 与日志均一致，ELF 同时与该容器原件逐字节一致。

| 本地分组 | 重连心跳 | 探针 | 字节 | ELF SHA-256 |
| --- | --- | --- | ---: | --- |
| `codex_cloud` | `1798787901055` → `1798787916054` | Cargo | 458416 | `6d8bb0128b912a3e02f6cc44882056b5c2d6a4464b6c0bd6d9692b4b26f0b95a` |
| `antigravity_remote` | `1798788028826` → `1798788043826` | Cargo | 458416 | `6d8bb0128b912a3e02f6cc44882056b5c2d6a4464b6c0bd6d9692b4b26f0b95a` |
| `muse_vm` | `1798788153471` → `1798788168471` | rustc | 4508112 | `0477228d535c08716bab766f266c746fbcdea806b42c238ac2d2eaa3095eb3b0` |

收紧单设备授权匹配、隔离凭据子进程后完整复跑 3/3 通过。按上表顺序，第二轮心跳为 `1798788324756` → `1798788339762`、`1798788451516` → `1798788466486`、`1798788580016` → `1798788595013`，编译原件字节数及摘要均与第一轮一致。另用两个独立服务进程共享日志目录，并发请求同一停机代次，模拟丢失回执并更换令牌后再请求，测试驱动合计只收到一次启动调用。

##### 生产实测（与上表隔离环境无关）

生产预检：Hub `0.5.6` 健康检查正常，本机计算授权已过期，网页要求重新登录。未取得三台原机的新热唤醒回执或厂商停机、启动、运行三段证据。参考 [Codex Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)、[Antigravity Remote Agents](https://antigravity.google/docs/remote-agents/)、[Meta Secure VM](https://www.meta.com/help/superintelligence/1047255454427887/)，未核实可由本项目直接控制这三台原实例的公开电源接口。

**生产续验（北京时间 2027-01-01）：** 登录后个人工作区的五条云设备记录均离线，原编译设备为 Antigravity `4531ef`、Codex `616be9`、Muse `319f72`。当时三台均未提供 Hub 唤醒入口；离线本身不证明厂商已停机。

14:30:34，Antigravity 原会话 `3648c75a-5458-4a00-a605-8bc1bcae7b38` 明示 `This chat's environment is paused`。通过厂商页面单次 `Resume environment`，经 `Resuming environment…`、`Starting terminal…`，14:30:45 已可用终端。原项目 `d1a98fb0-02a2-4b9f-b765-9df2a465b397` 下 `4531ef` 的设备状态仍在、目录锁被占用，原节点进程已运行约 21 分钟，节点 SHA-256 为 `d95337ea8f85a240eb0523dc75a3300fce5a6b9d6356d82c62950cafcddef04b`。没有重新配对或另起进程。14:31:47 刷新 Hub，同一设备已在线可用，占用 0/4 槽。以上是厂商暂停后手动恢复、原节点自动重连；不是关机重启、无人值守厂商启动或从 Orch 待命态唤醒的证明。

#### Antigravity 原机严格热唤醒通过（2027-01-01，北京时间）

14:34 复核时前述旧进程已经退出，设备锁空闲，Hub 回到离线。以下为独立一轮，不能拼接成厂商自动启动记录。经用户确认，在个人工作区领取仅为 `4531ef` 增加生命周期权限的短期计算授权。原终端核对 `node.json` 存在、设备目录及上次保留的 Cargo 修复副本 SHA-256 `f79195d9d0c0d5c80b45b2834b644fd68301069a4cd952c17202feffd3f669c5`，以 `timeout -s INT -k 12 700` 和 `--managed` 限时重连。未配对、安装或替换设备。Hub 确认 `ready`、`joined=true`、`rustProbeReady=true` 后，执行一次 `compute sleep`，实测 `standby`、`changed=true`。

- `verify-cloud.cjs --lifecycle` 从原机待命开始，`warm` 实际改变状态至 `ready`。心跳 `1798785563191` → `1798785578199`（15008 ms）。四文件 Cargo 探针 437 B，源摘要 `0e6fc2011a3a919a2b309abf3ddbf36a2769e80e6469b241f7ebc0aa3c0d2ba1`。仅限原机，禁止断线重派，未发送业务仓库。`cents: null` 表示未知，不代表免费。
- 生产任务 `task_s8369bfad84a128df1fd23e2cb7c0adef`，事件 `#493` 批准、`#494` 定向路由、`#495` 唯一启动、`#498` Release 构建 0.81 s、`#499` Cargo 退出码 0。自动休眠 `changed=true`，同一启动器回到 `standby`，复取前后均核实待命。启动器会话摘要 `5c735db4b0e426ec38ecc40a05ae6b75992967010c23a35e7825e78fa2b3b8ba`。
- 两次独立取回的 x86-64 ELF 逐字节相同、标记正确；原 VM 对 `orch-out-cfa0ecaac80c56d6e38e734524941b76/release/orch-cloud-probe` 独立执行 `stat` 和 `sha256sum`，与两份本地文件一致：445344 B，SHA-256 `6ee6d35886d266e76fbd0bd5ddc571a90dc4cb993705cf49114bcf81189d2b28`。两份事件日志 SHA-256 均为 `70d2cefa703aaedafb785e6d9d89d6aa804c7d10499e9852a7db5957bffc5fd9`。未执行产物。复查节点离线、启动器待命；待命不等于厂商关机。

收尾：原机在待命时核对启动器参数、设备 ID 及无子任务后，仅结束本次限时托管进程，复核 `DIR_LOCK_FREE`、`STATE_PRESENT`。本地执行 `orch logout`，凭据库复查 `saved: false`。

#### Codex Cloud 原会话重连与严格热唤醒（2027-01-01，北京时间）

个人工作区仅为 `616be9` 增加临时生命周期权限。旧版 `codex cloud list` 未列出该会话；从桌面端确认原无仓库 Cloud 会话空闲后，续接原线程一次，未新建云任务或替换设备。限时使用原私有 HOME、Rust 1.88.0 和已缓存的正式启动器及节点。Hub 在发送前记录 `offline / reconnect_original`，`compute watch-reconnect` 于 `1798786155570` 取得离线基线，原机心跳 `1798786159242` → `1798786174246`，`ready`，`vendor: null`。这证明原会话可恢复同一设备，不证明该 VM 先前已经停机。

- 原机空闲后执行 `compute sleep`，`standby`、`changed=true`。从待命审核并运行 `verify-cloud.cjs --lifecycle`，只分发前述同摘要 437 B Cargo 探针，禁止重派；估价未知。`warm` 确认 `ready`、`changed=true`，心跳 `1798786217258` → `1798786232264`（15006 ms）。重连与热唤醒回执中的启动器会话摘要均为 `25e7a72645ac66e4b83abe25222be0850400469f51e75038435f6fb32af99f54`。
- 生产任务 `task_s45ca261bacf4bd258663c023a503b1b5`：`#501` 批准、`#502` 定向路由、`#503` 唯一启动、`#515` Release 构建 0.57 s、`#516` Cargo 退出码 0。仅有 `sum_squares` 未使用警告。自动休眠 `changed=true`，同一启动器回到 `standby`，复取前后保持待命，Hub 另查 `offline / standby / warm`。
- 两次取回 ELF 逐字节相同、架构与标记正确，425440 B，SHA-256 `9d8f72b1581c131b1e9c5dc41651c5679a8956f126785c6c5b8a91ca4866b0d7`。两份事件日志 SHA-256 均为 `4f45ea6d0355226061baac8bc7a88db10f3bf0c93657acc672f14ad91a18dc85`。未运行产物。虽与上次 ELF 摘要相同，本次使用独立目录 `orch-out-c7ca8850c7cbfe46bcefeaa1d22e9d7a`，旧任务不能替代本轮原件核对。

原云会话收尾时独立报告，本轮仅新增 `orch-out-c7ca8850c7cbfe46bcefeaa1d22e9d7a/release/orch-cloud-probe`，大小与 SHA-256 和两次下载完全一致。前台启动器按 480 秒时限退出（124，不是编译退出码），设备锁释放、原状态文件保留。环境标识相同，厂商 VM 启动代次和暂停恢复状态未知。**Codex Cloud 原机严格热唤醒通过，未取得厂商开机证明。**

#### Muse 原机重连与严格热唤醒通过（2027-01-01，北京时间）

原「Muse Secure VM 云端编译测试」旁聊本轮离线预检返回 Linux x86_64，`319f72` 原目录与非链接普通状态文件仍在、设备目录锁空闲、`rustc 1.101.0` 可用，保留的启动器 SHA-256 `6616f6c1b38bf6f42b8b6eb4707b8ceb7540e5593193fc953371c54e16d8bc43`。未读凭据内容。厂商未提供本轮 VM 启动或恢复状态；不能由原目录仍在推断冷启动。

个人工作区仅为 `319f72` 增加临时生命周期权限。原旁聊复用已校验的启动器与缓存节点，限时 720 秒前台重连。`watch-reconnect` 离线基线 `1798786899768`，心跳 `1798786910253` → `1798786925251`，`ready`、`vendor: null`。Muse 对原 Hub 的外联逐次提示，仅按次放行，未授予站点永久权限。首个 `sleep` 在 `control_lost` 时被本地拒绝，恢复控制轮询后才成功进入 `standby`、`changed=true`。

- 从待命审核并运行 `verify-cloud.cjs --lifecycle --rustc`，仅发送 `main.rs` 51 B，源摘要 `454a3f1d3f57e8b37ddc8cad1a5ab970efb5e2d660a1cc6013ec6847d96d1e66`，仅限原机、不重派，估价未知。`warm` 到 `ready`、`changed=true`，心跳 `1798787022706` → `1798787037711`（15005 ms）。启动器会话摘要从原机重连到验收始终为 `590f8ae7ea40bf3e224292645fd89b5ef98aba24e6c9bbf19c370b8e57269f37`。
- 生产任务 `task_s7737730d751902f96514e323ff584f65`：`#518` 批准、`#519` 定向路由、`#520` 唯一启动、`#522` rustc 退出码 0。自动休眠 `changed=true`，复取前后均为同一启动器 `standby`。两份 x86-64 ELF 标记正确、逐字节相同，日志 SHA-256 均为 `e2435005f0a05579308f70cc55c0983b33b09d6975c5269cd34a711f94c8aa6f`。
- 原机独立报告本轮新文件 `build-30b236a57cdeaae0f70193d4f12369f1` 为 4607112 B，SHA-256 `07c971a38e57068f3c64087b0c7d4f52d47024e978e5f646a3e6c662fcd7c4a0`，与两次取回一致。未运行产物。复取后另查 Hub 为 `offline / reconnect_original`；退出临时 CLI 授权后本机 `saved: false`。收尾拒绝额外空闲外联，原机报告控制连接中断、需要设备授权，前台启动器 `END=1`（不是编译退出码），目录锁释放、状态文件保留，未重试。

**本轮结论：** 三台原机严格热唤醒、单次编译、自动休眠和待命复取均通过。Muse 的外联审批有人参与，不是无人值守网络验收。厂商侧仅 Antigravity 实测了原环境从暂停手动恢复；Codex、Muse 只证明原设备重连。三家均未获得能核验原实例、操作号与启动代次的厂商自动冷启动回执。未配置对应私有服务时保持 `manual_required`，不可将 Docker 结果、线程续接或 Hub 离线算作厂商开机。

**无人值守接入复核（2027-01-01）：** 本机固定版 `codex 0.155.1` 未提供 `exec --cloud resume`，桌面内置 CLI 的云线程续接也不是 VM 电源回执。[OpenAI sandbox lifecycle](https://developers.openai.com/api/docs/guides/agents-api/environments/lifecycle) 的自行管理计算示例针对 `self_hosted`，并不授予现有 Codex Cloud 线程的主机控制权。[Antigravity Remote Agents](https://antigravity.google/docs/remote-agents/) 的新会话会分配新环境，原会话的 `Resume environment` 与可查询启动代次的条件启动是不同能力。[Muse Network](https://muse.ai/blog/how-we-built-muse-network) 描述的对端唤醒也不提供本项目所需的实例控制合同。当前未发现可对三台原机执行上述操作的受信生产绑定，未把会话 ID 当实例 ID，未切换到其他云资源。

### 路线 B：原会话自动续接

适用范围是**设备已离线、原云会话仍可访问、原 HOME 和已配对状态仍在**。不是 `warm`，也不修改 `cold-start` 的厂商电源证明。依赖有效的 Hub 计算登录和能访问原会话的宿主；不创建新环境、不自动登录、不代批外联、不重配设备。前台验收窗口为 210 秒，不适合长编译。

所有者在 Windows 的 `%LOCALAPPDATA%/OrchCompute/sessions/bindings.json` 或 Unix 的 `~/.orch-compute/sessions/bindings.json` 登记私有 JSON 数组，目录和文件仅本人可访问（Unix `0700` / `0600`）。每项字段：`origin`（规范 HTTPS Hub 源）、`workspace`（64 位小写十六进制）、`node_id`（完整设备编号）、`thread`（原会话小写 UUID）、`binary` 与 `launcher`（原机缓存节点和启动器的 SHA-256）。不得写入密钥、可执行命令或登录 URL。设备和会话均须唯一；Antigravity 项目取自设备编号。不要从聊天回复或工程文件自动登记绑定。

- `orch compute resume-session --pin ID` 只读预检。加 `--handoff` 后，stderr 一次性发出含私有地址、随机编号、截止时间和限定指令的 JSON，供受信代理在两分钟内交接；不要转发日志。仓库技能 `.agents/skills/orch-session-resume/SKILL.md` 描述实际投递流程。**单独运行 CLI 不会操作厂商**。stdout 的 `delivery: unverified` 表示须另核受理与原会话回执，不能只凭心跳判定发送成功。
- 嵌入式宿主用 `await createClient(transport,{sessionHost}).resumeSession(pin)`。`sessionHost.originalPage(url,signal)` 须返回独占的、已登录原会话的 Playwright Page，不得兜底新会话。网页适配器按英文可访问名称检查地址、草稿、忙碌及审批；仅在原 Antigravity 明示暂停时可点击一次 `Resume environment`。Codex 由宿主提供 `readThread(args,signal)` 和 `sendMessageToThread(args,signal)`，对应桌面端同名工具的结构化返回；仅续接 `durable` 空闲原线程，沿用模型。宿主须落实用户授权和取消。仅在获得发送回执并观察原机两次心跳后返回 `delivery: accepted`；不等于厂商电源证明。
- 同一私有目录以 Hub、工作区、原设备和离线前最后心跳的摘要排他创建 `.claim`，不跨电脑互斥。未确认或超时不自动解除、不换目标、不重发。核对原回执和用户授权后，只观察已有请求使用 `compute watch-reconnect --pin ID`。新心跳之后再次离线属于新一轮。观察总时限 300 秒，要求同一托管启动器、非零容量、定向可调度、两次递增有效心跳且估价未变。`vendor: null` 表示没有厂商开机证据。

- 若**原会话最终回执已确认同编号进程退出、锁释放、状态保留**，阻塞已处理且用户授权复测，可在原 300 秒观察窗口结束后执行 `orch compute resume-session --pin ID --handoff --after-exit <原编号>`。这是操作者对退出的确认，CLI 不会从超时推断退出。仅接受当前离线基线原 `.claim` 的编号，另以 `.after-exit.claim` 排他登记一次新交接；两条记录均保留，不自动重试，不适用于 SDK 自动投递。

#### 独立调度器与编译触发

`scheduler serve` 是独立 Node 22 进程，不依赖提交终端或对话轮次。一次仅运行一个实例，串行处理，最多 16 条等待。**不是开机服务**，主机重启需重新启动；不扫描项目、不从网页自动接受任务、不接收外部 HTTP。旧的 `compute build` 不会隐式唤醒厂商。首次配置：

1. 准备好上述绑定和仅本人可写的授权目录。Windows 下预建 `%LOCALAPPDATA%\OrchCompute\scheduler`，关闭该目录的 ACL 继承，仅保留当前用户、SYSTEM、Administrators。`edge-host.ps1 -Check` 只读检查，不注册。Unix 使用 `~/.orch-compute/scheduler`，权限 `0700`。使用个人工作区的标准 `orch login https://<hub>`；仅在明确授权后使用 `--renew-for 1d` 等可续期授权。不要使用 `--lifecycle`、直连或 `ORCH_COMPUTE_SESSION`。
2. `node apps/orch-cli/compute/pack.mjs <私有目录下的新版本目录>`，下文 `orch` 表示 `node <版本目录>/apps/orch-cli/compute/orch.cjs`。在独立终端执行 `orch scheduler serve`，另一个终端执行 `orch scheduler status`。`running` 仅表示本机服务运行，不证明已授权或已连接到云端。
3. Windows Edge：经授权后在目标登录配置加载版本目录的 `apps/orch-cli/compute/extension`，核实扩展 ID，从该版本目录执行 `powershell.exe -NoProfile -File apps/orch-cli/compute/edge-host.ps1 -ExtensionId <ID>`。只注册当前用户的 `com.yamiyu.orch`，仅允许该扩展；已存在时拒绝覆盖。保持 Edge 运行，连接断开后扩展每分钟尝试重连本机服务，不重投云请求。确认 `edge: true`。扩展具有 `antigravity.google.com` 和 `muse.ai` 的页面读写能力；程序只匹配本地绑定的原地址，核实设备历史和空草稿，最多点一次恢复及发送。登录失效、多个同一会话标签或外联审批需人工处理。停用时在 Edge 禁用扩展，并停止调度器；不会自动清理登记、登录或历史。
   扩展 0.2.0 需要同步更新原生宿主 `edge-native.cjs` 和调度器；原目录升级后在 Edge 重新加载扩展。`edge: true` 只表示管道连接，须再见 `edgeProtocol: 2`。`orch scheduler inspect ID` 只检查原页面（缺页时会新开不抢焦点的窗口），不填草稿、不点击恢复或发送、不占用离线基线。`duplicate` / `frozen` / `not_loaded` / `busy` / `draft` / `controls` 分别表示标签重复、冻结或丢弃、地址或历史未就绪、忙碌或审批、已有草稿、控件不可用。预检失败可在处理原因后再次检查。
4. Codex Cloud：通过受信宿主进程 `require('./scheduler.cjs').serve({sessionHost})` 提供上述 `readThread` 和 `sendMessageToThread`，替代裸 `scheduler serve`。裸进程不继承聊天工具，`durable: false` 时拒绝离线 Codex 任务，不创建新任务代替原线程。`edge` / `durable` 不是厂商受理回执。`scheduler inspect ID` 对 Codex 仅读取原线程元数据，检查 `durable`、线程编号、类型和 `idle`。独立任务在占位前做同样检查，发送前再次复核；受理后在 `receipt.turnId` 保留原轮次。预检失败不占位，发送阶段的失败仍不可重放。

```powershell
# 仓库根目录；$pin 必须是完整原机编号。只读预览，确认文件清单、摘要、价格及命令。
node apps/orch-cli/compute/orch.cjs compute plan apps/orch-cli/compute/probe --on-demand --pin $pin --release
# 由提交者或已有获准的构建系统传递本次指纹，不在调度器中盲批新计划。
$env:ORCH_COMPUTE_APPROVAL = '<已核准的 approval>'
node apps/orch-cli/compute/orch.cjs compute build apps/orch-cli/compute/probe --on-demand --pin $pin --release --auto
node apps/orch-cli/compute/orch.cjs scheduler status <key>
```

仅支持单台托管 Linux x86_64 CPU 编译机，`offline` 时按需投递，`ready` 时复核在线会话后直接编译，`standby` 仍走热唤醒。指纹有效期最长 30 分钟，绑定私有清单、源码、参数、固定设备、估价与离线心跳或在线启动器。投递前检查宿主，发送不明后禁止重投。双心跳后重算计划，校验原启动器、报价和源码后才允许上传，固定原机、禁重派。`queued` 不是已完成；保留 `key`，读 `status.json` 中的 `ids` 和 `report`。默认输出到本机该编号私有目录，`--out` 只接受已有本机目录。成功须同一任务唯一启动、退出 0，复取两个目录的产物和事件逐字节一致；上述 51 B 探针还核对 x86-64 ELF 与标记，不执行产物。`orch scheduler stop` 排空已接收请求再退出。异常退出不自动重放落盘请求；旧的非终态记录按未确认处理，凭原编号核对。

扩展 0.2.0 在 `checking` 阶段先接收**不含指令**的页面检查，通过后调度器再次读取离线基线并独占登记，再用不同编号投递。`sending` 起不得凭超时或历史中没看到消息推定未发送。受理后立即持久化 `observing` 与 `receipt`，即使之后心跳超时也保留受理事实。`ready` 才表示已确认双心跳。

**独立验收状态（2027-01-01，北京时间）：未通过。** Windows 独立进程已接入真实 Edge 原生消息宿主，生产 Hub 三台原机均从离线开始。下列是 `--on-demand` 独立试验，不能用代理辅助结果替代。

| 原设备 | 实际证据 |
| --- | --- |
| Antigravity `4531ef` | 16:30 请求 `11420740fe31c47cab0a3d10597a2d66`，编号 `c25ee5b6-6e13-469f-a71f-4fb0901cb5d7`。0.1.0 扩展打开了原项目后台页，但未确认受理。检查时页面仍在加载，稍后历史有原设备、无本次编号，草稿为空。心跳仍是 `1798789525879`。 |
| Muse `319f72` | 请求 `a7a7a78329f6df56d105ea321b585b85`，编号 `66242b56-3924-49ae-8e51-22696e02fbc1`。0.1.0 投递超时，原旁聊历史未见本次编号；心跳仍是 `1798790298225`。 |
| Codex `616be9` | 原线程在桌面 `durable` 宿主空闲。独立进程 `durable: false`；本机 `codex-cli 0.155.1` 的 `app-server` 对相同 ID 执行 `thread/read` 返回 `thread not loaded`。只读计划通过，未投递。 |

前两项均为 `unconfirmed`，保留 `.claim`，未重投；三台均未上传源码或创建编译任务。0.2.0 的页面检查、队列投递、双心跳、编译和复取已有本地模拟覆盖，原生消息子进程及管道为真实进程通信。仍需另验真实恢复与构建。

**16:40–16:44 复核：** 重新加载 0.2.0 后实测 `edgeProtocol: 2`。`scheduler inspect` 对 Antigravity 原页面返回 `ready: true, sent: false`，仅表示页面就绪；Muse 返回 `frozen`，未发送。两台原机均未出现新心跳或相应退出回执。`compute plan --on-demand` 与队列执行现在先查当前离线基线的占位，再做页面预检；真正投递前仍排他创建占位。两台生产原机的只读计划均准确返回上表原编号并拒绝重投。重新加载扩展、重启调度器或授权到期均不解除占位。

**16:47–16:51 复核：** 确认无草稿后刷新 Antigravity 原项目，最新可见退出回执为 `ee46c7ed`（退出 124、锁释放、状态保留），属于下方辅助验收，不能作为 `c25ee5b6` 的退出证明。Muse 原标签 `frozen: true, discarded: false`，归另一浏览器会话控制，未解除冻结。桌面工具只读确认 Codex 原线程 `idle`，本机独立进程 `scheduler inspect` 返回 `未配置 durable 原线程宿主`。16:48:40 单次计算授权到期，未续期。本次未发送新指令或提交构建。

**17:06–17:14 生产复核：** 线上 0.5.6 不识别续期码，改用同工作区无直连的标准短期授权（17:27:17 到期）。Antigravity `inspect` 仍为 `ready: true, sent: false`，原项目未见 `c25ee5b6`；Muse 原标签仍为 `frozen`。上表两个请求仍为 `unconfirmed`，心跳与离线占位不变，两次计划均按原编号拒绝重投。Codex 原线程 `idle`，原机离线，51 B 探针计划通过，但独立宿主仍为 `durable: false`。三机均未新建编译任务，独立验收仍为 0/3。

**17:14–17:15 常驻进程换版：** 旧队列空闲排空，进程退出 0；新进程 17:14:14 启动，17:15:14 原生宿主自动重连，`edge: true, edgeProtocol: 2`。未重新加载扩展或重投任务。新版对三台生产原机逐一执行 `scheduler inspect`，依次为 Antigravity 页面就绪且未发送、Muse 冻结、Codex 缺失独立宿主。原请求状态未改变。

**本地续期验收（非生产）：** 旧夹具使用 60 天登录，与生产最长 1 小时不符。改用 30 分钟登录，真实 `workerd` 和 CLI 完成 1 天授权、刷新、并发凭据校验、退出后拒绝访问和续期；模拟时钟另验自然到期、最后一小时、截止和常驻任务中途轮换。尚未在线上签发续授权。

#### 路线 B 代理辅助真实验收（2027-01-01，北京时间）

本轮使用短期计算授权、CLI 单向交接与宿主工具，先 Antigravity，后 Codex 和 Muse。三台均从 `offline` 开始，各向原会话发送一次，未换机、配对或代批。下列实测不是独立 SDK 宿主常驻运行测试。两次成功构建均只发送上述 51 B `main.rs`，指定原机、禁重派，估价未知；各自唯一启动，ELF 标记、架构、两次取回的字节与事件日志一致，未执行产物。

| 原设备 | 原会话回执与 Hub 证据 | 编译与收尾 |
| --- | --- | --- |
| Antigravity `4531ef` | `ee46c7ed-b78a-4d74-a643-51d55428f5ec`，原项目消息受理，未点恢复按钮；心跳 `1798789316863` → `1798789331862`，`ready`，启动器摘要 `513e0292307f054e5ced0ba713b2881364b4c2ccb8d6eaff4ef150b132bd9a3e` | `task_s9364c22e6782eb88407dfbd391c18af3`，`#526`，4492608 B，SHA-256 `b439656b279a48ce9e28d1d95d38c3bf9136dc87dc6ef539a1ee9865b75005ec`。启动器限时退出 124，锁释放，状态保留。 |
| Codex `616be9` | `610325c5-a0b1-4a5c-9b2d-92be4089aefe`，原线程 `turnId=01a2d032-711d-77b6-a7dd-69f3452ab61b`；心跳 `1798789330283` → `1798789345291`，`ready`，启动器摘要 `f1709a6d4d6e412de20d5c7ddaef316e5593d072a82a6db850568f69bfe1061c` | `task_s2dffc8efed5774d52342040ebb7b7f9c`，`#532`，3673232 B，SHA-256 `2e9a3457aee7a5f37a5dce34eea42c578956b767c5b850a8243c38c4f5cbabf9`。启动器限时退出 124，锁释放，状态保留。 |
| Muse `319f72` | `e21089ea-5d38-4977-a9d6-7e44194b9342`，原旁聊确认预检和启动，报告 WebSocket 超时。页面同时要求共享信息给 `yamiyu.com` 和访问 `orch.yamiyu.com`，前者的永久许可覆盖全部子域。 | 300 秒观察超时，没有确认原机双心跳，未分发探针，**无人值守未通过**。未替用户扩大站点权限。 |

首轮两台通过；三台最终在 Hub 均为 `offline`。不能仅据离线推断 Muse 进程已退出或授权请求已失效。

#### Muse 长期许可后复测（2027-01-01，北京时间）

原旁聊已确认首轮 `e21089ea-5d38-4977-a9d6-7e44194b9342` 限时退出 124、锁释放、状态保留。经用户明确授权，核对 `Access orch.yamiyu.com` 和 `Share info with yamiyu.com` 审批历史均为 `Site always allowed`。使用 `--after-exit`，在原设备、原会话、原离线基线下交接一次新编号 `b3479470-faa5-468c-bc3f-2352f95b59eb`。本次无需点击审批，未再配对或更换环境。

- Hub 心跳从 `1798787232736` 更新到 `1798790104262` → `1798790119267`，同一启动器摘要 `29315f61a7a204d20ff03958d5362dadb7a4c5b3fe74463eb590c33c6d33c835`，`ready`。CLI 单向交接为 `delivery: unverified`，另核对原旁聊同编号最终回执。只读探针预检首次 `fetch failed`，重查成功，未重复提交。
- 同一 51 B `main.rs`，定向原机，估价未知、禁重派。生产任务 `task_s7a4b3b455d9c2bc46ccfd7077957eab2`：`#536` 批准、`#537` 路由、`#538` 唯一启动、`#540` rustc 退出 0。两次取回 x86-64 ELF，标记正确，4607112 B，SHA-256 `07c971a38e57068f3c64087b0c7d4f52d47024e978e5f646a3e6c662fcd7c4a0`，日志 SHA-256 `1cd3e19cd151f275057772bab4799eb892acd63b5f9f3da6637eae43d58d4a45`；两次文件与日志均逐字节相同，未执行产物。
- 原旁聊报告已启动，限时退出 124、锁释放、状态保留，同时报告「控制连接中断，210 秒内未重连成功」。Hub 最后控制时间 `1798790294994`、心跳 `1798790298225`，收尾 `offline`、无会话、无待回传，临时计算授权已退出。以 Hub 和任务事件确认本次确实恢复并完成构建，不推定末段断线后再次恢复，也不证明长期稳定。

**代理辅助结论：** 三家均已实测由代理在已登录宿主中续接离线原机、取得双心跳、编译并复取。不是独立常驻服务的生产验收；`vendor: null`，没有从厂商已确认关机状态开机的证明。

### 自动取回编译产物

可先在任务详情点「后台回传」，登记成功后可关闭网页，设备前台终端仍需运行。在「计算单元池 → 设备详情」查看待回传、可取回、失败状态和到期时间，点击文件名返回原任务取回。登记窗口从第一次请求起计，重复点击不延长。浏览器实际写入本地文件时仍须保持页面打开。

在新版托管节点的 `build` 工作区准备非敏感源码，以 `rustc`、`cc`、`gcc`、`g++`、`clang` 或 `clang++` 提交命令，最后两个参数须为单独的 `-o` 和唯一输出文件名（例如 `probe.rs`、`-o`、`probe-001`，表单每行一项）。不要复用其他任务的输出路径。任务详情中点击「自动取回」，选择目标工作区内的保存位置，正常审批并保持网页和设备前台终端打开。仅支持下载的浏览器改用「下载产物」，保存为 `.bin`。这不会自动上传源码、解压或执行产物。

仅限指定账号、指定节点成功执行的任务。启动器拒绝目录穿越、符号链接、非普通文件和超出任务时间窗口的文件。普通输出只接受单链接；SDK 的 `cargo build --frozen` 使用独立的 `orch-out-<编号>/<debug 或 release>/<bin>`。若有第二个硬链接，须在同一配置目录的 `deps/` 或 `build/<bin>/<16 位小写十六进制>/out/<bin 中的连字符换为下划线>` 验证为同一设备、同一 inode。后一种布局仅支持包名与二进制同名。单文件 1 字节至 16 MiB，每工作区至多 8 条同时有效的回传记录，分块暂存于该账号的 SQLite，登记后 30 分钟到期。浏览器核对总长和 SHA-256 后才写入；校验确保传输一致，不证明设备可信。关闭或刷新页面后须重新选择目标。请勿传输敏感文件。

节点在前台运行，不会安装系统服务。进程退出后，在同一设备的「详情 → 复制重连命令」复用 `$HOME/.orch/<node_id>/node.json`。环境重置或凭据遗失可按上文恢复；不要复制状态文件给其他设备。没有安装包的 Worker 或原生 Hub 使用「设备直连」兼容模式：预装支持 `--pair-code -` 的 `orch-node`，运行命令后在终端隐藏输入一次性配对码，不要写入脚本、聊天或仓库。该模式关闭弹窗只清除显示。

自 0.4.1 起，自动安装命令在系统 HOME 不可写且没有该节点目录时，仅对本次子进程使用 `/tmp/orch-home-<uid>`。已有目录必须是当前用户持有、权限 0700 的真实目录。此路径须允许执行，清理临时空间后身份会丢失；需要跨会话持久化时，在首次安装和重连前均指定同一个私有可写 HOME，不要使用源码目录。启动器以 `Orchestrator-Cloud-Launcher/1.0` 标识自身，不关闭 TLS 验证或跟随重定向。

自 0.4.2 起，Linux 自动启动器按当前 Hub 解析 `HTTPS_PROXY`、`NO_PROXY` 和 `SSL_CERT_FILE`，通过标准输入管道将配置交给节点。配对和 WSS 共用同一 HTTPS 客户端；支持 HTTP(S) 代理的 CONNECT 和绝对路径 PEM 证书包。代理配置不写入设备状态、命令行或任务环境。仅使用可信环境提供的证书和代理；厂商拒绝升级连接时不能判定入池。

| 环境 | 在哪里启动 | 限制 |
| --- | --- | --- |
| OpenAI · Codex Cloud | 已选环境中能看到实时输出的云端 Shell | 需允许任务期间向 Hub 发起 POST、WebSocket；一次性 setup 成功不算节点在线。 |
| Google · Antigravity | 设备直连可填项目 ID、`https://antigravity.google.com/remote?project=<ID>` 或 `/remote/<会话 UUID>?project=<ID>` 完整链接，在对应云会话的 Terminal 运行 | 入池只提交项目 ID，云会话链接仅用于当次返回。核对执行位置为 Remote。`outside-of-project` 仅人工探测；不能用本机 Remote Control 替代云端。 |
| Meta · Muse Secure VM | 受控 VM 内能持续运行、显示设备码的会话 | `secure-vm` 是别名；若只有结束后才返回结果的聊天工具，使用人工交接。 |

### 构建与本地验证

SBA 在 Ubuntu 从同一份锁定源码构建 Worker 和 Linux 节点，单独暂存网页、启动器与节点，摘要写入 Worker 构建常量，未附带安装包时不声明自动安装能力。二进制不写入 `apps/web/dist`，不依赖本机文件服务器。公网运行需核实目标系统的 glibc 兼容性、厂商许可、出站策略、环境生命周期及工作区持久化。

构建 Worker 后：

- `cargo build --locked -p orch-node` 后执行 `node .sba/tests/cloud-join-smoke.mjs`，覆盖预装节点兼容路径。
- Linux x86_64 执行 `cargo build --release --locked --target x86_64-unknown-linux-gnu -p orch-node`，Windows 可用本机 Linux 容器编译到同一项目的 `target/x86_64-unknown-linux-gnu/release/orch-node`。`node .sba/tests/local-account-preview.mjs 54260 --cloud-node` 打开模拟账号预览。
- Docker Desktop 本机备有 `rust:1.98.0-bookworm` 时运行 `node .sba/tests/cloud-launch-smoke.mjs`。两个模拟账号、真实 Worker 与三组新旧容器验证同源分发、重启恢复、取消和并发领取、设备码授权、心跳、休眠唤醒、同设备重连、空状态替换、审批、Rust 编译和分块产物逐字节比对。Codex 夹具使用只读 HOME、临时自签证书与仅允许固定回环目标的 CONNECT 代理。
- 在上述命令末尾追加两个路径参数 `<playwright-core 目录> <Chrome 可执行文件>` 可联测真实浏览器。用隔离的本地临时目录运行，只向回环测试账号发送合成的多文件 Rust 工程及含路径依赖的 Cargo 工程。未启用隧道时还会将同一工程分发给两个恢复后的节点，分别审批执行不同包的 `cargo test --frozen`。不会调用厂商服务，不能作为真实云端验收。
- 在隔离 Linux 环境运行 `python3 -B .sba/tests/cloud-project-sync.py apps/orch-node/cloud-launch.py`，检查传输中断后只拉取缺块、跨块 UTF-8、校验拒绝与设备缓存篡改。

### 2026-12-31 三种云端配置（北京时间，本地回环）

模拟账号、回环 Worker 和本地 Docker 中，三组普通节点首次加入及换机恢复分别完成审批、编译、回传，六份结果各 4,501,824 字节，与对应容器内产物逐字节相同。只读盘点同时验证 `rustProbeReady`，不输出控制会话。复测时曾遇到 Docker 冷启动超过一分钟、回环读取连接重置。脚本分开计时容器启动、校验下载与设备码，仅读取目录或产物时遇到 `ECONNRESET` 可重试一次。

这里用的是 12 月 27 日本地已有的 Linux 编译节点，不支持 `--evaluator only`；不能作为新版 Linux 握手或 Forge 专用节点验收。当前源码只对云传输将连接预算设为 45 秒，配对请求和 WebSocket 升级各 60 秒，不重放一次性配对。实际厂商入池还须核实各自环境的认证心跳、定向任务及回执。

### 2026-12-27 计算计划与工程同步（本地回环）

重建的 Worker 与 Docker 节点、Chrome、合成账号通过上述回环测试。首次心跳前并发为零，待命时已批准的 Python 任务保持 `queued`，恢复后由原节点执行成功。含跨块中文字符的 5 文件 Cargo 工程首次分发后只修改一个库文件，复查仅上传该文件，再完成离线编译。并行工作流中 `demo`、`part` 在两个不同节点上分别执行成功；这证明分发和独立调度，不代表编译耗时加速或厂商实机可用。
- 可选：将 `ORCH_TEST_CLOUDFLARED` 设为受信任的本机 `cloudflared` 绝对路径再执行上述测试。仅替换阶段经过临时公网 HTTPS/WSS；只转发两个摘要固定的安装包和单个合成工作区的设备控制与 WebSocket。账号、审批和任务 API 保留在本机。隧道不可用时测试失败，不会降级为本地成功。这不是厂商实机或生产部署验收。

### 2026-12-27 冷恢复公网传输验收（北京时间）

候选代码、隔离 Worker、合成账号。临时域名首次 TLS 握手失败，延长就绪等待后，首页、登录、任务、MCP 和所有者控制路由均拒绝访问。`codex_cloud`、`antigravity_remote`、`muse_vm` 三组原容器停止后，各用一个无原状态的新 Linux 容器通过公网 HTTPS/WSS 申请恢复；工作区所有者确认恢复码，原 ID 心跳重新就绪，再审批执行 `rustc`。三次回传均与容器内产物逐字节一致（4,501,472 字节，SHA-256 `3c3c6481d78418e7a97c93871f6b2f0e26788d41f7591fd29642b458dcb12039`），设备总数仍为 3。此处未调用厂商创建接口，未替换生产设备或升级生产实例。

### 2026-12-26 正式版 0.4.1 复验（UTC）

Codex Cloud 已下载节点并显示设备码，控制面确认授权，但未确认设备心跳。云端未生成 `node.json`，环境提供 HTTPS 代理和 CA 文件，旧启动器未将其交给节点。不能把授权回执当作入池成功。

### 2026-12-26 正式版 0.4.0 复验（UTC）

正式部署后，两个正式入口的网页和启动器摘要均匹配。以下为真实厂商会话，均未确认经过认证的心跳：

- Codex Cloud：curl 下载启动器和节点成功，匿名 POST 与 Upgrade 均返回 401。原始启动器创建目录失败，诊断为 HOME 只读（errno 30）。默认 Python 下载返回 403，在部署方本机也复现了 Cloudflare 1010。临时修改命令在执行前被云会话拒绝，未配对。
- Muse Secure VM：启动器摘要匹配，首次 12 秒超时；改为 90 秒并逐次确认匿名请求后，POST 与 Upgrade 分别用时 26.41、30.30 秒，均返回 401。这不是经过认证的 WSS。
- Antigravity：Standalone 终端无法解析正式域名（curl 6），也没有可直连的项目 ID。

### 2026-12-26 部署前公网直连验收（UTC）

**厂商直连 0/3；公网对照节点 1/1。** 无业务源码、厂商新授权或生产变更。原云会话的人工编译成绩不计入直连。按以下三层分别记录，不把 HTTP 200、WebSocket 101 或预设分组当作入池证明。

| 来源 | 临时公网探测入口（无凭据） | 正式域名公开 `GET /v1/health` | 入池 |
| --- | --- | --- | --- |
| Codex Cloud 默认环境 | Shell 显示 Linux x86_64、rustc 1.101.0，GET 403 后停止，未发 POST 或 WebSocket | Shell 显示 200 | 未配对 |
| Muse Secure VM | 原旁聊报告 Linux x86_64、rustc 1.101.0，GET 403，POST 和 WebSocket 各 12 秒超时（curl 28） | 旁聊报告 200 | 未配对 |
| Antigravity | 重新登录后确认原云会话为 Standalone（`outside-of-project`）；不将独立会话冒充项目 | 未测 | 未配对 |

03:31–03:36：第一条快速隧道的 HTTP/2 连接遇到 `TLS handshake with edge error: EOF`，关闭后以 QUIC 建立另一条独立探测入口。仅返回固定内容，不连接管理端。对照 GET、POST 为 200，WebSocket 握手为 101；入口记录没有来自上述厂商专用路径的请求。无法判定 403 由哪一层返回。两个环境可以访问正式域名的公开健康页，不证明能下载节点、POST 配对或保持 WSS。正式域名上本次启动器的精确摘要路径为 404。Codex 周剩余显示 82% → 81%，额度 0；Muse 事后显示免费周已用 1%、额外已用 0%。无单次账单，不据此推算费用。

03:41:15–03:42:02：Docker Desktop 的 Linux x86_64 容器经公网 HTTPS/WSS 访问本机隔离 Worker，不是云厂商设备或部署在云上的 Hub。临时入口只转发两项按摘要固定的安装包、单一测试工作区的 claim、配对和节点 WebSocket；首页、登录、管理任务、构建和 MCP 对照请求均为 404。使用合成账号、本机生成的设备码授权流程和真实 `orch-node`。此前一轮在最后退出时 `docker exec` 与容器结束竞态，改为由夹具等待确认退出后，以新隔离实例完成以下整轮：

- 启动器 SHA-256 `08f970006c486c125f1a802450ba89a967546b2732edb9470ba01a469ece8358`，节点 SHA-256 `eb1d2b9f02d600b1056c288c32c5340d23325f38276e2d3a140889ce138ef78d`。设备码确认前未入池，配对 200、WSS 101 后观测 `joined=true` 且 `status=ready`。
- 探针由夹具预置在节点 `build` 工作区，不是 Hub 同步源码。任务 `task_dcc375ead7ef6cb6` 强制进入审批，获准后固定在该设备运行 `rustc probe.rs -o probe`，状态 `succeeded`。仅在同一容器验证输出 `public-control-26`。源码 SHA-256 `febd67ed1f6cdde819c63389d4812a66cbc379e36519667d425a98126eade214`，产物 SHA-256 `dfd08be1069ed8866aea19c8a8c32b4d2bbdea93831c1b1daf9b2e1216b7503e`。
- SIGINT 后 `offline`、`joined=false`；复用原状态文件第二次 WSS 101，重新 `ready`，共只出现一次设备码。最终停止后再次确认离线，容器退出码为 0，关闭测试入口和 Worker。

后续优先使用获准的固定测试域名。仓库 `node .sba/tests/preview-draft-preflight.mjs` 对当前合成草案返回 2：回调不匹配，浏览器主机、回调、客户端和密钥引用共用。它不是线上配置审计。不要直接发布该草案，或把本机模拟登录门禁暴露到公网。正式复验须使用各厂商允许的出站策略和隔离环境，重复验证下载、配对、认证心跳、审批编译、断线与重连。

## 人工交接（实验性）

**Rust 编译、测试与 ZIP 回收通过 3/3，业务工程验收 0 个**。Antigravity 使用预装工具链，Codex Cloud 默认环境和 Muse 旁聊在原会话安装官方 Rust 后通过。均为隔离 Native Hub 管理的人工探测，不是 Agent 通过 MCP 完成的项目构建，也不是自动派发、正式可用或生产部署。

### 导入交接配置

在「添加单元」选择服务商 →「人工交接」或「手动填写」，保存后从服务商「记录」查看。默认配置为 OpenAI `asenvcfg_base`、Google `outside-of-project`（仅探测）、Meta `secure-vm`（本地别名，不是远端 VM ID）。这些是环境描述，不是账号凭据。不会读取浏览器登录态、调用付费服务、触发探测或授予项目权限。交接配置需要完成连接探测和项目授权后才能启用。

原生 Hub 可在启动前用 `ORCH_CLOUD_IMPORTS` 指定非敏感的 JSON 数组，按服务商替换对应预设。例如：

```powershell
$env:ORCH_CLOUD_IMPORTS='[{"provider":"antigravity_remote","name":"编译项目","environment":"my-project"}]'
```

允许 `codex_cloud`、`antigravity_remote`、`muse_vm` 各一项，字段只允许 `provider`、`name`、`environment`，不要放密钥或令牌。管理端 `GET /v1/builds` 提供 `cloud_imports`；向同一路径提交 `{"action":"import","provider":"…","key":"…"}` 以核对配置版本并保存。相同服务商和环境复用原单元，不覆盖名称、授权、探测或运行中任务；多条同名环境不自动合并。多个账号共用相同环境标识时，可用「手动填写」单独登记。

## 首次云端实测（2026-12-25 UTC）

- `22:07:53–22:11:52 UTC`：探测单 `016957843b797663d3854cef1da1be15`，`orch-probe` / `rust-smoke`，源码 SHA-256 `d82aef3f3880aa5c2e9d3b5d28fb7e05499b30804db00a671e38de52b07fa692`。云会话编号留在本地证据和 Hub，不进仓库。`running` 为事后登记，不表示远端开始时刻。
- Antigravity Web → `No Project` / `Standalone`，显示 `Cloud Conversation`，会话选择 `Request Review`，未使用 Remote Control。未配置全局网络秘密和环境变量。模型仅回复 READY；操作者在同一会话的 Terminal 运行原始交接脚本，未授权仓库、联网安装或调用业务脚本。
- `/home/antigravity` 可写，无 checkout。Linux x86_64，`nproc` 和进程亲和性均为 4，`/proc/meminfo` 的 MemTotal 为 16,394,876 KiB，磁盘可用 86,874 MiB。未读到 cgroup 内存限制，故 `memory_mib: null`；不把系统可见内存当作保证额度。Python 3.12.16，rustc/Cargo 1.100.0，`x86_64-unknown-linux-gnu`。
- `cargo build --offline --release`、`cargo test --offline --locked --release` 和探针运行均成功。`source ok → build ok → test ok`，退出码 0，脚本耗时 884 ms，不含会话启动、人工交接或下载。
- 远端 `sha256sum` 与本地复算一致：`receipt.json` 450,481 字节，`ed95380f712f4c42f886ae9d79d3f12ff26401ab6e1c3a1058a36ab32669cf07`；内嵌 `build.zip` 337,334 字节，`a372c6c5cf39a17501fc672bec4b66f9a164448f2be20bbef4e5b454243c31f0`。只下载原始 JSON；Hub 校验 ZIP、CRC 和 ELF 后导出，重启同库重取字节一致。未在本机运行云端二进制。
- Google AI Pro 的 Gemini 周/五小时剩余均从 100% 显示到 100%，手动刷新后提示已有消耗；不能据此认定消耗为零。未购买额度、未启用付费选项，未获得单次费用明细。并发、平台超时、远端进程取消、跨会话恢复、真实仓库和大包回传仍未验。

## 另外两端的首次失败（2026-12-25 UTC）

两次正式执行使用与上文同一份内置 Rust 源码，未打开业务仓库、安装依赖或使用关联设备。两端均只执行一次，`toolchain failed`，退出码 1，耗时 1 ms；未到源码写入、编译、测试或打包阶段。小回执通过官方纯文本预览取回，按 UTF-8 原文复算与云端摘要一致，Native Hub 验收为 `failed`，重启后两项仍停用、未连接、不可接单。仅证明本次环境和小文本回传，不证明通用文件回收能力。官方会话 ID 记在隔离库与本机证据中，不入仓库。

| 记录 | Codex Cloud | Muse Secure VM |
| --- | --- | --- |
| 环境证据 | ChatGPT → Codex → 位置「云端 · 默认环境」，`asenvcfg_base` 无关联仓库；云端 Shell 输出与文件预览 | Muse 新旁聊，报告在 `/home/hatch` 执行；原始回执与后续只读诊断一致，无独立终端证明 |
| 单号 | `3025e0857447944736162236e5d3eb51` | `40ad993646c1e9a06681430c7c865709` |
| Linux x86_64 | 进程可见 5 核，cgroup 16,384 MiB，临时目录可用 30,550 MiB | 进程可见 4 核，内存限制未知，临时目录可用 512 MiB |
| 工具链 | Python 3.12.14；PATH 未找到 rustc、cargo、rustup；三个常规 bin 目录未找到可执行的 rustc 或 cargo | Python 3.12.3；PATH 未找到 rustc 或 cargo |
| 交接脚本 SHA-256 | `017a9e47c2a322f0bad9caa776737c9459827dfd387799af7b820f338f2ebb8f` | `f0f4e2f0b13eb614b3caeb4470798d09d27ab3ca77f2586a741924511b257fa2` |
| 原始回执 SHA-256 | 608 字节，`95ecf8455f2b1fcc5d5b85b599d9273eeaf2e89c4b8bd9b8f384d7e2bfa60611` | 601 字节，`e607daea539a03cc6a3373de4cb634f70f140f727bcf8f0323c39ca499907966` |
| 额度显示 | Pro 周剩余 72% → 71%，额度余额显示 0 | 免费周已用 1% → 1%，额外额度已用 0% → 0% |

未开启付费或购买额度；百分比为账户界面读数，不代表单任务消耗或账单。未获取单次费用。上述脚本摘要针对实测版本，之后的探针已增加缺失工具分项诊断，以新单上的摘要为准。

Codex 前单 `70d87a5e25892a095253336b60fcd812` 的聊天附件未挂载至云端。补交内联原文后，Shell 在执行前的时间检查退出 99（22:45:06 UTC），未启动 bash。确认后从 `timed_out` 转为 `stopped`。新单在原会话由已核验模板无损传入，仅编号不同；整份脚本与 Hub SHA-256 匹配，22:47:03 UTC 执行。不能仅凭网页上传成功认定云端可读取文件，也不能把交接超时当成可重放许可。

## 安装官方 Rust 后复测（2026-12-25 UTC）

经用户批准，在两条原云会话的独立私有目录安装。两端报告从 `https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init` 获取安装器，与官方同路径 `.sha256` 校验一致：`dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13`。使用 `-y --profile minimal --no-modify-path --default-toolchain stable`，不修改全局 PATH 或环境模板。两端均有 cc 和 ld，安装后 rustc 和 Cargo 均为 1.101.0，含安装器各占约 623 MiB。Muse 报告过 `$HOME differs from euid-obtained home directory` 警告，安装退出码为 0。

使用同一内置源码，分别新建探测单，不重放旧单。Codex 由已核验模板生成本次脚本，Muse 使用原始 TXT 附件。两端均在执行前核对整份脚本摘要，执行一次，`source ok → build ok → test ok`，退出码 0。耗时仅为脚本计时，不含安装、排队、人工传递和回收。

| 记录 | Codex Cloud | Muse Secure VM |
| --- | --- | --- |
| 单号 | `608e94899eac3a7d7d3801978ba72808` | `ba2cee36958749a68a14861b900526ff` |
| 远端报告执行时间 / Hub 验收时间（UTC） | 23:08:31 / 23:09:54 | 23:10:36 / 23:12:31 |
| 脚本耗时 | 492 ms | 1,758 ms |
| 可见 CPU / cgroup 内存 / 工作目录可用空间 | 5 核 / 16,384 MiB / 29,926 MiB | 4 核 / 未知 / 151,714 MiB |
| 交接脚本 SHA-256 | `40aa46124e04ee9357bdf301f393db44cc6936675c6f8b248d901899a1f4b4e3` | `c25cda660a6fbad84a48faa33d3da3d64675ca7b45b48e60c71522f7f77e8d7c` |
| 原始回执 SHA-256 | 450,635 字节，`fc420840111eccd0f69918797c6008bf87c922bcd9fdb80367acf39237a75d86` | 450,612 字节，`666cbd3f4156ba36cdb2d72ee899722c060cb4f0a822cc37e1962c2dea8f166a` |
| build.zip SHA-256 | 337,454 字节，`a186cf55ad7dc259c73fe73c5e70a90b516e223b8af3a1ce96bf5850ed48df45` | 337,438 字节，`bca5782d33ac5f796700189f3d53aae6713c37c68b4c806510940f9374f7bbfa` |

两端通过官方文件预览回收原样 TXT，Codex 需要先点 `Show full line`。本地回执和 ZIP 摘要分别与各自的云端结果一致，Hub 重启后两单仍为 `succeeded`，重新导出的 ZIP 与首次导出及回执内嵌字节一致。另用 Python 复核单条目、CRC 和 x86_64 ELF 头，未在本机执行。两端产物并非逐字节相同，未验证可复现构建。重启时两项均为 `operator_attested`、`enabled=false`、`accepting_requests=false`，队列为空。未更改生产实例。

复测后账户显示 Codex Pro 周剩余 99%、额度 0；Muse 免费周已用 1%、额外已用 0%。无单次账单，不能用历史百分比推算费用。此次允许测试产生费用，不改变常规调度的费用限制；未购买额度或调整计费设置。

## 下一步与授权范围

1. [Antigravity](https://antigravity.google.com/) 的 `outside-of-project` 仅限探测，不是可传入 `--project` 的项目 ID。Hub 禁止为它配置仓库、启用或调度项目。不要为首次成功单再次粘贴脚本。真实项目须另建资源，重新核对项目 ID、仓库、权限、依赖和[额度](https://antigravity.google/docs/plans/)，在实际环境探测。
2. 不假设新会话继承工具链。复用前核对版本与路径，设置专属 `RUSTUP_HOME`、`CARGO_HOME` 和 `TMPDIR`，将实际 `toolchains/stable-x86_64-unknown-linux-gnu/bin` 加到进程 PATH 最前。runner 为子进程另设 HOME 和 CARGO_HOME；Muse 此次使用家目录下的 TMPDIR，不是首次的 512 MiB 临时盘。新环境重新探测，安装和联网须另核授权，无须为探针授权全部仓库。
3. 真实项目另行批准。只读预检 Gateway 本地提交 `133ebb886c826e81d38f112e2826372ef66cb6b4`：Git 树 8195 项，3 个路径命中当前 runner 的排除规则（其中 2 个环境文件名），会在提取阶段拒绝整个任务；没有覆盖完整 Linux 验证与打包的单一 `.sh` 入口。先解决可授权的源码范围、原有完整测试入口和大文件回收，不要直接授予整个仓库或改用部署脚本。此检查不读取被排除文件的内容，也不判断其是否有真实密钥。

## 能力矩阵

| 后端 | 核对事实与登录入口 | 当前阻塞 / 复核办法 |
| --- | --- | --- |
| [Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud) | 本机 `codex.cmd` 0.155.1 与桌面包 `codex.exe` 0.179.0-alpha.5.1 的 `login status` 均为 ChatGPT 登录。前者 `cloud exec --env <ENV_ID>`，有 `cloud list/status/diff/apply`；后者 `exec --cloud --env <ENV_ID>`，无旧 `cloud` 子命令。按实际二进制 `--help` 选用，不能混用。 | 环境列表只见重复的 Default（`asenvcfg_base`，可运行），关联仓库为空。去 [官方入口](https://chatgpt.com/codex) 核实账号、环境、仓库权限与费用。只在原云任务核对执行、日志、停止和文件下载；diff/apply 不是二进制回传，不能拿补丁覆盖工作树。 |
| [Antigravity Remote Agents](https://antigravity.google/docs/remote-agents/) | [官方网页](https://antigravity.google.com/)独立会话的 Terminal、Open File 和 Download File 已实测。CLI 另有 `agy --remote-agent --project <ID>`、`--conversation` / `--resume`、`!` Bash，本次不是 CLI 实测。 | 项目模式须用 `/projects` 核实 ID；出现 `Project Not Found` 即停止，避免误用默认项目。检查 `/permissions`；不能用本地 `agy -p` 或 `--remote-control` 替代。未验证自动提交。 |
| [Meta Muse Secure VM](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) | [Muse](https://muse.ai/) 原旁聊限时启动 Orch 节点后，已通过生产单文件 Rust 自动编译及二进制回收，不是 Manus 或本地 Muse Code。 | 依赖原 VM 工具链和逐次外联审批。回传经 Orch，不代表厂商提供通用 SSH、任务 API 或直接下载；不启用无人值守，不提取 Cookie 或模拟内部协议。 |

另见 [Codex 源码](https://github.com/openai/codex)、[Meta 帮助](https://www.meta.com/help/superintelligence/2074655449783957/)。

## Loom 本机与下属设备

从 **计算单元池 → Loom → 接入计算** 查看本机 `loom orch enable` 命令或下属设备过渡配对命令，详见 [Loom 计算单元](LOOM_COMPUTE.md)。仅有目录快照的主机不代表直连节点。未配对执行器的在线主机也可选择 **人工编译探测**；下属设备还须有活动会话且 Otter 已连接并空闲。两种执行路径不同时占用同一目标。

管理员在目标设备的 Linux x86_64 环境运行探测脚本，登记运行并导回回执，再从该设备的 **详情 → 项目授权** 配置项目并 **启用**。客户端提交 `submit_build` 时必须显式指定已授权的 `resource_id`；每台设备同时只接一个任务。交接前再次核对目标与脚本。此路径为人工交接，不通过 Loom 目录下发命令，也不自动安装工具链或启动 SSH。

工作区绑定、目录修订及登记租约必须有效（自最近登记起 5 分钟）。设备离线、通道不可用或租约到期时不再接受新交接；绑定版本或登记代次变化后须重新探测和授权。已交接的任务不会自动停止，可从 Loom 的 **记录** 核对并处理。

## 管理员操作

Antigravity 独立探测：先确认浏览器下载位置在本机隔离目录，再打开空白云会话，选择 `Request Review`，确认云端标志和 Terminal 已就绪后才开始计时。探针独占创建 `~/orch-probe-<任务 ID>/`，同名目录存在即拒绝执行；工作树和 `private.log` 不在导出目录。用 **Open File → Workspace → 刷新 → 对应目录 → receipt.json → More actions → Download File** 下载。独立执行 `sha256sum build.zip receipt.json`，核对两份摘要。只上传回执，勿把浏览器默认下载目录当作长期存储。

1. 使用现有 Native 管理员或 NAccount 登录。进入主导航 **计算单元池**（`#pool`，兼容旧链接 `#resources/builds`），选择 **添加单元**，填写名称和环境/项目非敏感标识。不粘贴密码、Cookie、密钥、连接串或整个登录 URL。身份范围为当前 Hub / 个人工作区；每个云端单元对应一个人工维护的官方会话环境，不是常驻机器。
2. 在相应官方页面或 CLI 完成登录。**本版没有 OAuth 回调、供应商会话托管、自动探活或计费接口**。未核实账号、隔离、权限、可用额度及零新增费用前不执行。官方入口由管理员操作，Agent 只持有 Orchestrator 权限。断开只停用并作废探测会话，不注销供应商、不停止已提交任务。
3. 打开确认无额外费用的专用云环境后点“连接探测”。五分钟内在对应远端执行详情中的脚本一次，登记官方任务/会话编号。脚本包含固定的无依赖 Rust 工程，不传本地目录。只允许执行原脚本、取回回执；禁止代理改代码、纠错、重复尝试、开 PR、发布或部署。无法约束行为时不要交接。若用任务对话，明确这些限制；远程终端优先。
4. 对照官方远程标志、任务号、环境、终端输出和文件路径，独立核实进程结束。只通过获准的下载入口取回 `receipt.json`，内含 ZIP、平台、日志摘要与清单；在详情选文件并校验。不要提交 `private.log`。无文件出口、无法确认执行位置、费用不明或任务失联时保持未验证，申请取消并到官方会话处理。只在确认从未启动或确已停止后释放槽位。
5. 探测通过表示**管理员确认 + 回执校验**（`operator_attested`），有效一小时，并非平台签名证明。探测失败、过期或换账号须重新认证和探测。切换供应商账号前先断开并核对所有旧任务。CPU 为进程可见逻辑核数，内存为可读的 cgroup v2 限额，磁盘为工作目录可用空间；缺测值为 `null`，不推断物理规格。
6. “外部 AI 授权”只预选 `builds_use`，不会自动签发。签发后返回“项目授权”，按名称、编号和有效期勾选客户端，不选仅管理员。保存时复核清单，撤销或过期的客户端不能新增授权。配置精确的 GitHub `owner/repo`、40 位小写 commit、配置名、已审查的相对 `.sh` 路径、产物相对路径 `target/…` 和 30–3600 秒时限。一个资源一个配置；保存即停用，有未完成请求时不能改授权。授权和探测齐备后再显式启用。
7. Agent 申请后，管理员检查负载、费用、提交及项目再点“接单”。在该远端项目的已授权仓库根目录执行，登记并回收同第 3–4 步。控制面**不会启动本地编译**。若提交不确定，先核对原会话和任务 ID，不再次粘贴。管理 API 为 `GET /v1/builds` 与 `POST /v1/builds`；管理员看全部活动及最近 30 条结束记录。`inspect` 使用构建 ID，不要用资源 ID。

“继续处理”返回原任务。复制前重新读取交接状态和脚本；这不能撤回已复制的内容。以交接单的脚本 SHA-256 核对云端文件（UTF-8、LF、无额外末尾换行），不符则停止。探针的 `rustc lookup failed` 或 `cargo lookup failed` 表示在 PATH 中找不到对应工具，不推断整个系统未安装。

回执二选一：选择原始 `.json` 或逐字节相同的 `.txt` 文件；或者展开“或粘贴回执”，只从官方文件预览粘贴完整原文并填写**云端回执文件**的 SHA-256（不是脚本或 ZIP 的摘要）。预览缺字、被截断或格式化后摘要不符则停止。浏览器先核对字段、请求、平台、日志格式及成功产物的长度、文件标志与 SHA-256，通过并确认才上传。Hub 仍独立校验 ZIP、CRC、ELF 及任务状态。

## Agent 合同

沿用 Native `/mcp` 或 Worker `/w/<workspace>/mcp` 与原 Bearer 机制。`tools/list` 可按 `category: "builds"` 发现。仅有效外部客户端与 Hub 所有者支持，短期任务委托令牌不继承。工作区、客户端、项目/版本授权均在服务端判断，不能在参数传身份、源码、路径、命令或供应商凭据。

| 工具 | arguments / 返回 |
| --- | --- |
| `list_build_resources` | `{}`，只展示授权配置。看 `accepting_requests` 及 `mode: "manual"`，不等于可自动执行。 |
| `submit_build` | 见下。省略 `resource_id` 时按匹配且有效的供应商活动负载选取，返回 `id` 与 `queued`；无匹配明确拒绝。 |
| `get_build_status` | `{"id":"…"}`，状态、时间、平台和清单。 |
| `get_build_logs` | `{"id":"…","cursor":0}`，返回 `lines` 与下次 `cursor`。记录状态时间和受限阶段/错误码，不提供云端实时 stdout。 |
| `cancel_build` | `{"id":"…"}`。排队直接取消；交接后只请求人工核实，不能据此重发。 |
| `fetch_build_artifacts` | `{"id":"…"}`，仅成功任务，返回 `manifest`、`platform`、`lines` 和 `zip_base64`。避免把大块 Base64 注入模型上下文；客户端应截取工具结果直接保存。 |
| `get_build_history` | `{}`，仅本人当前仍获授权的最近记录（至多 50 条）。 |

示例（值均为占位数据，以发现结果为准）：

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"submit_build","arguments":{"key":"1234567890abcdef1234567890abcdef","project":"org/repo","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","target":"x86_64-unknown-linux-gnu","profile":"release"}}}
```

每个逻辑请求随机生成 128 位小写十六进制 key。丢响应时仅用同一令牌、同一 key 和完全相同参数有限重查（建议一次）；变参冲突，换令牌不继承结果。不自动重试云执行或自动转本地。撤销客户端阻止后续访问和未交接脚本读取，已复制或已启动的脚本必须在供应商侧另行停止。

## 安全与限制

- 复用现有引擎、MCP 授权、控制台、Native SQLite 写锁和 Worker 每账号 SQLite DO。独立受限队列，不进入通用 `Command` 派发。当前每工作区最多 64 个资源、64 个活动任务、每主体 8 个。按供应商 FIFO，供应商及项目各限一项交接，跨供应商不同项目可并行。限制是控制面保护，不是实测配额；不同工作区/其他客户端用量仍须人工核实。
- `queued → handoff → running → succeeded/failed`。队列一小时到期为 `queue_timeout`；接单起计算时限，含传输与人工回收。超时在下一次访问时结算，`timed_out` 和 `cancel_pending` 不放槽，管理员核实后分别变为 `stopped` 和 `cancelled`。重启按原记录续查，不重放，超时不代表远端退出。禁用、断开或撤销造成的旧排队请求须取消或等待超时。
- 仅已批准的完整远端 GitHub checkout，不传本地未提交内容。入口核对 origin、HEAD，按固定 commit 提取普通 blob，拒绝链接、子模块、典型秘密和历史目录；不拷贝 `.git`、未跟踪文件或本机缓存。**路径过滤不等于秘密扫描**，且远端 checkout 发生在脚本之前，审批时必须先核实整个仓库可交给供应商。构建入口是可信代码，临时目录不是沙箱；仅允许无生产凭据、最小权限、隔离的官方环境。
- 需要 Linux x86_64 GNU、Python 3.9+、Rust/Cargo；项目还需 Bash、Git、`Cargo.lock`。每次独立工作目录和 Cargo 目录。项目脚本负责完整锁定构建、测试及原有门禁，必须失败即非零退出；配置名只映射已批准入口，不自动拼参数。依赖与网络权限需预先解决，未实现共享缓存、Windows/MSVC 或交叉编译。
- 只收单个 Linux ELF 的固定格式 `ZIP_STORED`，文件名 `result.bin`，ZIP 上限 **1 MiB**。更大产物（包括未证实能装入的 Gateway）不能据此验收，不得通过删测试、换构建参数或裁剪发布包迁就上限。后续需验证官方大文件通道、分块/对象存储及保留策略。
- 校验任务、资源、平台、工具链、版本、配置、退出码、耗时、长度、SHA-256、ZIP 结构、CRC 与 ELF 头；不执行或解压，不能由哈希证明可信来源、真实测试或可运行性。原始回执隔离保存在数据库，下载再次复核；Web 单独下载带任务 ID 的 ZIP/清单。客户端另建工作树外的私有空目录，拒绝覆盖，核对 `manifest.spec` 与申请，严格解码后重算 SHA-256，未经独立验收不得运行、发布或部署。

## 本地验证、真实验收与回滚

- `cargo test --locked -p orch-daemon --lib store::builds`：实际 SQLite、MCP、合成回执，覆盖去重、越权、权限撤回、错版/哈希、并行、FIFO、失败、超时、重启和取消待确认。`python -B crates/orch-engine/tests/test_cloud_runner.py -v` 模拟编译子进程，实际执行打包和摘要代码。`node --test apps/web/tests/*.test.mjs` 校验单文件、身份切换与下载。按 README 重建 Worker 后运行 `node --test .sba/tests/*.test.mjs`，含本地 workerd 真实 Wasm SQL 恢复。以上均不是供应商或真人验收。
- 真实验收逐端记录：官方项目与任务编号、远端标志和环境、脱敏工作目录、工具链、资源实测、原始命令阶段与退出码、云端/下载 SHA-256、费用与额度前后差、停止与重连证据。任一项缺失标为待验。获准工程另用同一 commit、同一脚本与测试门禁，对照相同本机开发负载下的 CPU、内存、排队与耗时；未经批准不做本机重编译对照。
- 升级前保留原镜像/二进制及成员绑定的数据库备份。新表 `build_resources`、`build_jobs` 和索引 `build_active` 在初始化时增量创建，不改原任务数据。回执随库备份、未自动清理，须限制访问并检查容量。回滚先停用、核对所有远端进程、导出所需结果，撤销含 `builds_use` 的令牌（旧版不认识新枚举），再换回旧二进制及配套 Web/Worker。保留新增表，不删库；若需还原，在隔离实例验证原绑定和恢复点、核对后续写入后另行审批。
