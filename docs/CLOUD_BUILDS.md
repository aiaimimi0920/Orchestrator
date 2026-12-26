# 云端计算单元与人工交接

## 设备直连

1. 在带 Linux 安装包的公网 HTTPS 控制面选择「计算单元池 → 自动配置」，或「＋ 单元 → 设备直连」。服务商是管理员选择的分组，不是厂商认证证明。不会代登录、创建云环境、开放网络、安装 Rust 或修改仓库。
2. 在自己控制的隔离 Linux x86_64 环境运行弹窗里的 Bash 命令（需要 curl、sha256sum、mktemp、Python 3、可执行的私有目录、出站 HTTPS/WSS）。从当前 Hub 下载并核对启动器及 `orch-node` 的 SHA-256，自动创建独立 `build` 工作区。将目标进程显示的 8 位设备码输入面板，点击「授权设备」。只确认自己刚启动的进程；不要使用存有其他账号密钥的共享机器。即使清除了环境变量，审批通过的任务仍以该系统用户的权限运行。
3. 公网 NAccount 使用当前站点的 `/w/<workspace>`，设备主动请求 `/v1/cloud-joins`、`/v1/pairing/complete` 并连接 `/v1/nodes/ws`，不需要入站端口、浏览器会话或 Hub 管理密钥。`127.0.0.1` 仅本机联调。设备授权有效期 10 分钟，确认前关闭弹窗会尝试撤销。首个进程绑定随机凭据，其他进程不能接管；输错 3 次作废。配对码按工作区加密暂存，绑定设备 ID、环境及到期时间，确认后只交付一次，经 stdin 传给节点，不在浏览器、命令行或日志中显示。不能确认结果时先核对设备列表，不自动重放。
4. `POST /v1/builds` 的 `pair_cloud` 只签发配对信息。`GET /v1/builds` 的 `cloud_nodes` 依据已认证 WebSocket、首次及后续心跳、工作区、磁盘与槽位判断。只有 `joined=true` 才确认入池；`busy` 已入池但没有空槽。断线或心跳超过 90 秒不再可用。重新启动无需重复添加，永久退出请在设备管理移除。
5. 从设备详情新建任务，或在「新建任务 → 目标项目与调度选项」填写项目 ID（例如 `build`），点击「按资源选机」。选择器只考虑同项目、心跳新鲜、资源符合的直连设备，排除休眠、待唤醒和仅有快照的设备。按空闲槽比例、空闲 CPU、内存、磁盘打分，选中后固定设备，不在审批后自动换机。云端与 SSH 仍须审批，不接受额外环境变量、凭据租约、重试或跨机同步项目。若云环境无法运行节点，请使用人工交接；不将已登录、导入预设或历史回执计入直连设备。

### 资源与生命周期

`required_tags` 中保留 `orch:capacity:<最大 CPU 占用百分比>:<最小空闲 MiB>:<最小可用 GiB>:<最小空闲槽数>`（十进制整数）。例如 `orch:capacity:80:2048:5:1`。路由器在派发时重新检查，不是预留配额；不满足时不会把受限任务换到别的机器。普通标签仍按原规则匹配。

自动安装和重连命令带 `--managed`。Linux 启动器留在原终端，使用设备自身凭据轮询当前工作区的 `/v1/cloud-control`。旧进程须先使用新版命令启动一次。休眠仅在无活跃任务时受理，节点收到 SIGINT 后排空并退出。前台启动器继续待命，面板「唤醒」只重启原节点，不重新配对。待命上限是 Orch 本地策略（Codex 30、Antigravity 60、Muse 15 分钟），不是厂商保证，期间可能计费。关闭终端或环境回收会终止待命。45 秒未收到控制心跳即不再显示可热唤醒；不从超时推断回收或授权失效。可在离线详情中手动标记已核实的原因。

### 离线设备恢复

1. 原终端还在时优先使用「复制重连命令」。原环境已回收时，等控制心跳过期，在「计算单元池」选择原单元的「恢复设备」。只有当前工作区所有者可以发起恢复；在线、待命、唤醒中、存在设备会话或未结束的关联任务时不允许替换。
2. 可保存服务商的原会话链接。仅接受对应站点的已知会话路径；Antigravity 必须匹配项目 ID。链接只是书签，不代表授权。进入对应的隔离 Linux 环境运行 Bash；也可展开启动指令，在已登录的本机 Bash 使用 `codex cloud exec --env … --attempts 1` 或 `agy --remote-agent --project … -p`，或将 Muse 指令交给原会话。CLI 可能新建付费任务，不保证复用原 VM；不要在已关联敏感仓库或无法查看实时输出的环境中提交，不要同时启动两种方式。
3. 存在原设备状态时启动器直接重连。新环境没有 `node.json` 时，由新进程生成凭据，控制面只保存摘要。核对该终端显示的 8 位恢复码后选择「授权新环境」。有效期 10 分钟，输错三次作废；刷新后可「继续恢复」，不会延长有效期或再次创建任务。未授权时关闭弹窗会尝试撤销。原设备先恢复控制心跳会取消替换。
4. 授权不等于上线。新进程领取时再次核对原设备状态和任务，成功后原凭据立即失效，保留原单元 ID，不迁移原磁盘、源码、工具链或未完成的产物回传。须等认证连接、工作区与心跳通过后再派发任务。若领取后连接中断，先检查原终端和设备状态，切勿复制凭据文件或自动重放付费任务。

无人值守冷唤醒是独立的可选部署能力。管理员可给 Worker 绑定专用私有服务 `ORCH_CODEX_RESUME`、`ORCH_ANTIGRAVITY_RESUME`、`ORCH_MUSE_RESUME`。**默认没有绑定，不代表厂商提供公开启动 API。** 服务仅接收 `POST /v1/resume`、`Idempotency-Key`、JSON `{workspace,node_id,provider,environment|project|vm}`，必须按工作区与节点 ID 校验其预登记的目标，在自己受信的凭据域中完成原环境恢复，不能仅凭项目名或环境标签选择账号。禁止转发浏览器会话、节点令牌或任意命令。202/204 仅表示受理，401/403 表示需重新授权，410 表示已回收。结果不确定不自动重试，120 秒内防重复。只有实际节点再次通过 WS 与心跳检查才算在线。

### 自动取回编译产物

在新版托管节点的 `build` 工作区准备非敏感源码，以 `rustc`、`cc`、`gcc`、`g++`、`clang` 或 `clang++` 提交命令，最后两个参数须为单独的 `-o` 和唯一输出文件名（例如 `probe.rs`、`-o`、`probe-001`，表单每行一项）。不要复用其他任务的输出路径。任务详情中点击「自动取回」，选择目标工作区内的保存位置，正常审批并保持网页和设备前台终端打开。仅支持下载的浏览器改用「下载产物」，保存为 `.bin`。这不会自动上传源码、解压或执行产物。

仅限指定账号、指定节点成功执行的任务。启动器拒绝目录穿越、链接、多硬链接、非普通文件和超出任务时间窗口的文件；单文件 1 字节至 16 MiB，每工作区至多 8 条同时有效的回传记录，分块暂存于该账号的 SQLite，登记后 30 分钟到期。浏览器核对总长和 SHA-256 后才写入；校验确保传输一致，不证明设备可信。关闭或刷新页面后须重新选择目标。请勿传输敏感文件。

节点在前台运行，不会安装系统服务。进程退出后，在同一设备的「详情 → 复制重连命令」复用 `$HOME/.orch/<node_id>/node.json`。环境重置或凭据遗失可按上文恢复；不要复制状态文件给其他设备。没有安装包的 Worker 或原生 Hub 使用「设备直连」兼容模式：预装支持 `--pair-code -` 的 `orch-node`，运行命令后在终端隐藏输入一次性配对码，不要写入脚本、聊天或仓库。该模式关闭弹窗只清除显示。

自 0.4.1 起，自动安装命令在系统 HOME 不可写且没有该节点目录时，仅对本次子进程使用 `/tmp/orch-home-<uid>`。已有目录必须是当前用户持有、权限 0700 的真实目录。此路径须允许执行，清理临时空间后身份会丢失；需要跨会话持久化时，在首次安装和重连前均指定同一个私有可写 HOME，不要使用源码目录。启动器以 `Orchestrator-Cloud-Launcher/1.0` 标识自身，不关闭 TLS 验证或跟随重定向。

自 0.4.2 起，Linux 自动启动器按当前 Hub 解析 `HTTPS_PROXY`、`NO_PROXY` 和 `SSL_CERT_FILE`，通过标准输入管道将配置交给节点。配对和 WSS 共用同一 HTTPS 客户端；支持 HTTP(S) 代理的 CONNECT 和绝对路径 PEM 证书包。代理配置不写入设备状态、命令行或任务环境。仅使用可信环境提供的证书和代理；厂商拒绝升级连接时不能判定入池。

| 环境 | 在哪里启动 | 限制 |
| --- | --- | --- |
| OpenAI · Codex Cloud | 已选环境中能看到实时输出的云端 Shell | 需允许任务期间向 Hub 发起 POST、WebSocket；一次性 setup 成功不算节点在线。 |
| Google · Antigravity | 填写项目 ID 后在对应远程 Terminal 运行 | `outside-of-project` 仅人工探测，不能用本机终端代替云端。 |
| Meta · Muse Secure VM | 受控 VM 内能持续运行、显示设备码的会话 | `secure-vm` 是别名；若只有结束后才返回结果的聊天工具，使用人工交接。 |

### 构建与本地验证

SBA 在 Ubuntu 从同一份锁定源码构建 Worker 和 Linux 节点，单独暂存网页、启动器与节点，摘要写入 Worker 构建常量，未附带安装包时不声明自动安装能力。二进制不写入 `apps/web/dist`，不依赖本机文件服务器。公网运行需核实目标系统的 glibc 兼容性、厂商许可、出站策略、环境生命周期及工作区持久化。

构建 Worker 后：

- `cargo build --locked -p orch-node` 后执行 `node .sba/tests/cloud-join-smoke.mjs`，覆盖预装节点兼容路径。
- Linux x86_64 执行 `cargo build --release --locked --target x86_64-unknown-linux-gnu -p orch-node`，Windows 可用本机 Linux 容器编译到同一项目的 `target/x86_64-unknown-linux-gnu/release/orch-node`。`node .sba/tests/local-account-preview.mjs 54260 --cloud-node` 打开模拟账号预览。
- Docker Desktop 本机备有 `rust:1.98.0-bookworm` 时运行 `node .sba/tests/cloud-launch-smoke.mjs`。两个模拟账号、真实 Worker 与三组新旧容器验证同源分发、重启恢复、取消和并发领取、设备码授权、心跳、休眠唤醒、同设备重连、空状态替换、审批、Rust 编译和分块产物逐字节比对。Codex 夹具使用只读 HOME、临时自签证书与仅允许固定回环目标的 CONNECT 代理。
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
| [Meta Muse Secure VM](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) | [Muse](https://muse.ai/) 网页旁聊已验证脚本附件、会话执行和含 ZIP 的 TXT 回传，不是 Manus 或本地 Muse Code。 | 实测需单独安装 Rust；未核实通用 SSH、任务 API 或直接二进制下载。保持停用。不提取 Cookie 或模拟内部协议。 |

另见 [Codex 源码](https://github.com/openai/codex)、[Meta 帮助](https://www.meta.com/help/superintelligence/2074655449783957/)。

## Loom 下属设备

在 **计算单元池 → Loom** 中，已启用、在线且有活动设备会话、Otter 已连接并空闲的下属设备可以发起 **编译探测**。目标由当前工作区的 Loom 与设备记录共同确定，不按设备名称匹配。仅有目录快照的主机不代表直连节点。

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
