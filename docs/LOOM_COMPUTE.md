# Loom 本机和 Otter 计算单元

Loom 发布同一账号下的设备目录，`orch-node` 在每台目标机执行经审批的命令。Loom 控制连接只处理状态和目录查询；单独安装 Otter 不会开放命令执行。没有适配 `orch-node` 的平台不提供自动计算。

Loom 本机由 daemon 按需安装并托管 `orch-node`。按[方案 C](LOOM_NACCOUNT_PLAN.md#46-家庭设备的-orch-计算能力包方案-c)，Windows x86_64 下属设备在普通权限的 Otter 内单独授权。Loom 只发送签名清单和包字节；Otter 不接收源站地址、配对码、Hub 令牌或 MCP 委托。目标进程用匿名管道与 Otter 通信，任务、回执和产物均经 Loom 中继。没有可用通道时不会改派到本机。

## 发布者与部署前提

1. Orch AccountHub 配置 `NACCOUNT_ORCH_BINDING_STATUS=1`、有效的绑定状态查询服务端凭据和同一 NAccount 发行方。未能复核当前绑定时不会自动配对。使用与当前 Worker 配套的 Loom 和 `orch-node` 构建。
2. 在受信发布环境运行 `node scripts/loom-package.mjs <binary> <platform> <version> <new-output>`，通过标准输入提供 Ed25519 私钥 PEM，不放在参数、目录或日志中。平台为 `windows`、`linux` 或 `macos` 加 `-x86_64` 或 `-aarch64`；版本为三段整数；二进制上限 64 MiB。平台必须与实际可执行文件一致，目标端 `--loom-probe` 检查协议与平台。本次仅实测 Windows x86_64。
3. 在 HTTPS 静态源的 `/orch-packages/` 下先发布 `<sha256>.bin`，再发布 `<platform>.json`，允许直接读取及 Range，不依赖跳转。清单签名对应紧凑 UTF-8 JSON 数组 `["orch.loom-node.v1",platform,version,size,sha256]`，字节长度为整数，摘要为小写十六进制，签名为标准 Base64。没有 ZIP、安装脚本或清单指定的下载地址。
4. 在 **Loom daemon 进程** 配置 `LOOM_ORCH_PACKAGE_ORIGIN`（HTTPS 源，不含路径）和 `LOOM_ORCH_PACKAGE_KEY`（独立分发的原始 32 字节 Ed25519 公钥，标准 Base64，不是 PEM 或 DER）。不接受调用方提供公钥。未配置时仍可连接和发布目录，不允许启用执行器。
5. 在 **Otter 进程** 独立配置 `OTTER_ORCH_PACKAGE_KEY`，值与上述公钥相同。只用同时支持 `--loom-probe` 和 `--otter-probe` 的执行器，不要给 Otter 配置发布源。需要新版 Otter，已发布的 `v0.3.9` 不含此接收端。

### 静态源发布和回读

正式实例 `https://orch.yamiyu.com` 由 SpringBok 随 Worker 一起发布。仅在发布机首次建钥时使用 `scripts/New-LoomRelease.ps1 -InitializePublisher -Version <version>`；后续省略 `-InitializePublisher`，使用原用户的 DPAPI 发布密钥。把签名目录内的原始二进制按摘要发布到独立不可变 Git 提交，更新 `.sba/loom-release.json` 的提交、签名清单和公钥。部署时先验证签名、大小和摘要，客户端公钥另经可信通道核对，不从下载站自举。只将公钥与清单提交到主干，严禁提交私钥或使用测试密钥。更新原实例时保留现有主密钥与管理令牌，并通过受管密钥配置提供 `NACCOUNT_ORCH_CLIENT_SECRET`；部署后再运行下方 `check`。

发布机独立配置与 Loom 相同的 `LOOM_ORCH_PACKAGE_KEY` 公钥。将签名目录放在站点目录外，指定**已存在**、受信、禁止其他写者的本地站点根目录（不是 `orch-packages` 子目录）。示例：

```text
node scripts/loom-publish.mjs publish C:/Releases/node-1.2.0 windows-x86_64 C:/Sites/OrchPackages
node scripts/loom-publish.mjs check C:/Releases/node-1.2.0 windows-x86_64 https://packages.example.com
```

`publish` 只放入签名清单和对应原始文件，不执行包。先核对公钥、平台、版本和二进制，再校验落盘内容，最后在同一目录原子替换清单。相同版本和内容可重复发布；拒绝降级、同版本换包和损坏的既有构件。发布锁冲突时先核对其他发布进程和当前清单，不强制解锁。修复须签发更高版本，保留旧文件供在途下载使用。

站点由现有 HTTPS 服务提供，关闭目录列表，仅允许目标清单与摘要文件，清单不长时间缓存，二进制不做内容转换。`check` 用发布目录作基准，验证 HTTPS 清单签名、Range 和完整字节，禁止重定向。本地 `publish` 成功不代表公网已切换；站点部署和真实 Loom 启用需分别验收。

## 接入

1. 使用支持 Loom 直连的 NAccount 与 Orch AccountHub。Loom 登录时需有 `loom.bind` 权限；在 Orch 浏览器中登录同一账号。Native Admin Token 模式不接收此目录。**只使用 Loom 本机时不需要 Otter。**
2. 在连接本机 daemon 的 Loom 桌面打开 **设置 → Loom → 网络 → Orch 本机计算**（也可搜索 `Orch`）。输入已登记的 Orch HTTPS 源，不带 `/w/…` 或其他路径，点「接入 Orch」。本机管理不对浏览器或远程 daemon 开放。也可使用 CLI，默认读取本机 daemon 的认证文件：

   ```text
   loom orch connect https://orch.example.com
   loom orch status
   loom orch devices
   loom orch share <Otter-hostId-1> <Otter-hostId-2>
   ```

   首次连接默认只发布本机。`wsConnected: true` 表示控制通道在线，`lastConfirmedRevision` 表示已确认的目录修订。**仅共享下属设备时**才需要在 Loom 中批准相应设备并确认活动会话。`share` **替换**下属设备列表，不是追加；使用 `devices` 给出的 ID，不按名称或 IP 猜测。同一安装和目标重新登记时会保留本地共享选择，断开后会清除。
3. 在同一设置页指定独立、已存在且只包含已授权项目的父目录，例如 `C:/OrchProjects/build` 对应父目录 `C:/OrchProjects`、项目 ID `build`。Windows 使用本地 C:，不要使用链接、盘符根目录或与 Loom 控制目录重叠的路径。仅编译时留空 Herdr 配置，点击「启用本机计算」并确认。也可按 Orch **计算单元池 → Loom → 本机 → 接入计算** 中的命令操作：

   ```text
   loom orch enable "C:/OrchProjects"
   loom orch compute-status
   ```

   `compute-status` 中 `localPlatform` 是本机平台，`packageConfigured` 仅表示包源与公钥通过配置检查，不代表站点在线或包可用。`enable` 异步返回 `preparing`。Loom 使用自己的下载引擎，校验发布者、平台、签名、版本、大小、摘要，探测协议后再用安装身份请求本机一次性配对码，经子进程标准输入传递。`connected` 代表执行器收到 Welcome，不代表项目已有空闲槽。配对码和节点令牌不交给浏览器或 CLI。若已手工配对且凭据不在 Loom 托管目录中，不会自动抢占。

   可选：启用前运行 `loom orch prepare windows-x86_64` 只准备包，等待 `compute-status` 变为 `prepared`，不会配对或启动。准备和运行共用单一任务位。相同构件只取一次二进制；显式启用会检查清单，拒绝降级和同版本换包，命中缓存仍复核内容。`failed` 时查看 `code`，不执行未通过校验的包。旧包不会自动清理。

4. **受管 Otter**：在 Loom 本机设置的「Otter 设备计算」勾选目标并点「启用计算」，这一步会把选中设备加入共享列表，不替换其他设备。无需启用 Loom 本机计算。CLI 等价操作：

   ```text
   loom orch otter-status
   loom orch otter-enable <hostId-1> <hostId-2>
   loom orch otter-update <hostId-1> <hostId-2>
   loom orch otter-disable <hostId-1> <hostId-2>
   ```

   - 在各目标机先批准与这台 Loom 的 Device 连接，使用托盘「Loom · Orch 计算 → 允许安装签名组件并编译、测试项目…」，选好 C 盘独立项目父目录并确认。选择「允许 Herdr 会话…」才允许该设备按固定的本地配置启动 Agent。普通截图、投射或文件授权不能替代这两项授权。
   - `awaiting_consent` 表示尚未收到本代有效的计算请求；先核对 Otter 版本、本地权限和连接。设备端仅使用 HTTPS Device 客户端固定的私网、链路本地或回环地址。`POST /v1/otter/orch-compute` 校验设备身份、会话、序号及计算授权；同机/重复主机不能另开计算槽。机器标识只用于去重，不取代设备密钥。普通 Device 连接不开放任意转发。
   - 同摘要共用 Loom 下载缓存。目标端只收 384 KiB 分片并独立验证全部字节、签名、版本、平台与协议，传输中断后从 Loom 补发，不执行残包。`connected` 还须结合项目和空闲槽判断；`busy` 等待任务和驻留释放，`restored` 表示仍在使用受信旧版，检查 `code` 后用更高版本修复。宿主重启时按已保存范围重新核验；网络结果不确定的任务不自动重放。
   - Loom 停用会撤销对应计算授权并移除共享，离线设备重连时先核实授权。Otter 也可单独「撤销 Herdr 权限」或「撤销计算权限」。撤权或断开可能中止在途工作，先核对任务与驻留；本地授权和 Loom 共享各自管理，不会互相代开。
   - 在 Loom 停用再启用同一台设备，主机资源 ID 不变，但会分配新的执行器 ID。旧授权下的待批任务即使在重新启用后获批也会失败；新执行器不会接管旧队列。仍在排队的旧任务可手动取消，再为新节点提交。

5. **手工配对（仅命令）**：仅供已有直连节点兼容，不与受管方式混用。自行安装兼容版本 `orch-node`，只在目标机运行详情中的命令。状态文件放到仓库外、仅当前用户可读写的私有目录。示例：

   ```text
   orch-node --hub "https://orch.example.com/w/<workspace>" --node-id <弹窗中的完整节点ID> --projects-root "C:/OrchProjects" --state-file "C:/OrchPrivate/node.json" --pair-code -
   ```

   从标准输入粘贴一次性配对码并回车，最长有效 120 秒。不要把码写入命令、脚本或日志。码只绑定到指定工作区、登记代次和逻辑设备，**不证明实际物理机身份**。每个执行器使用独立状态文件；保持进程运行，重启执行器时沿用原参数并去掉 `--pair-code -`。
6. 等待心跳、项目和可用槽出现。打开该设备 **详情 → 新建任务**，核对固定节点、项目和命令，然后审批。例如在装有 Node.js 的两台电脑分别执行 `node`，参数每行一项：`-p`、`process.cwd()`，核对任务回执中的分配节点和实际目录。命令按执行器进程权限运行，工作目录不是系统沙箱。

## 本机和受管 Otter 编译与产物

在 **计算单元池 → 目标详情** 核对项目和工具标签。工具链由节点按本机环境探测，不随执行包安装。例如 `rustc` 标签表示可定位到程序，不能代替实际编译。项目内容须已在授权的子目录中；不会把此目录作为其他机器的主工作树或快照源。受管 Otter 的产物逐片经 Loom 验证并上传，只有 Hub 确认后才继续，失败不会尝试直连。

在 `build` 下有 `example.rs` 时，选择 **运行命令**，程序填 `rustc`，参数逐行填写：

```text
--crate-type=lib
--emit=obj
example.rs
-o
example.obj
```

需取回时勾选 **回传新产物**（API：`required_tags` 包含 `loom-output-v1`）。只接受 `rustc`、`cc`、`gcc`、`g++`、`clang`、`clang++` 的末尾 `-o` 和单个新文件名；不接受路径、链接、已有文件、空文件或超过 16 MiB 的文件。支持编译器绝对路径。未勾选的命令不会上传项目文件。

多文件或大文件改选 **回传新建的 orch-out/**（`loom-bundle-v1`，与单文件互斥）。让已审批命令在项目下新建 `orch-out/` 并只放入需要交付的文件，例如 `cmake --install build --prefix orch-out`。执行前已有同名文件或目录会拒绝运行；再次构建前先妥善归档上次结果，节点不会清空项目。返回 `orch-out.zip`，以该目录内的相对路径打包，空目录不保留。最多 256 个文件及目录条目、8 层子目录、相对路径 240 UTF-8 字节，拒绝点开头的条目、不可移植名称、大小写冲突、链接及空包。ZIP 不压缩，含索引上限 64 MiB；单文件和云端上限仍是 16 MiB。

只有命令成功才开始传输。执行器在任务结束前按 384 KiB 分块上送，工作区与云端回传共用 8 个名额、128 MiB 原始数据预算，从首块起保留 30 分钟。任务成功后由工作区所有者在任务详情或产物页下载，浏览器核对长度和 SHA-256 后才写入。回传失败不自动重跑；请先检查目标机上的结果，再选择新文件名。

## 可选 Herdr 与在线升级

- 默认只开放命令。Windows 本机如需驻留，按 [Herdr 前提](HERDR_RESIDENT.md) 准备同用户可见的 App、Core、独立适配器和项目 Space。首次启用改用 `loom orch enable "C:/OrchProjects" --herdr-config "C:/OrchPrivate/herdr.toml"`。配置须在项目与 Loom 控制目录之外，不超过 64 KiB。启动时复核原配置摘要，变更需停用后重新授权。`compute-status.herdr` 为 `true` 且项目有对应 `herdr:v1:agent:codex:<项目>` 标签，才可在固定节点选择 **Codex → Herdr 驻留终端**。
- 默认驻留只读。开发时在 `herdr.toml` 的 `[spaces]` **之前**加入 `writable_projects = ["build"]`，并在 `[spaces]` 中绑定 `build`。建议使用独立工作副本。节点额外标记 `herdr:write:v1:agent:codex:build` 后，选 **Implementer**，审批前核对任务详情的「项目权限」。后续消息复用原会话和权限，不支持升级只读会话、无头替代或换机。关闭驻留终端并核对退出回执后再升级或撤销授权。
- `compute-status` 为 `connected` 且 `canUpdate: true` 时运行 `loom orch update`。通过 `compute-status` 观察 `updateStatus` 和 `version`；`checking` 阶段旧版仍服务，`draining` 等待节点与 Hub 确认空闲。`busy` 不终止工作，待任务完成、释放驻留会话后再次执行更新。`switching` 后 `current` 表示版本已就绪或本来就是当前版。新进程未成功接入时只允许恢复仍受信的上次授权版本；`restored` 表示已恢复，查看 `updateError`，修复包应发布更高版本。`failed` 不表示升级成功，先核对主状态 `status`。运行中崩溃不重放任务。

### 启动失败排查

运行 `loom orch compute-status` 查看 `code`。停用或重启前先核对节点上是否还有任务，不要自动重发。

| `code` | 优先检查 |
| --- | --- |
| `orch_herdr_not_ready` | 检查独立配置、项目 Space 和适配器路径。确认 Loom 与可见的 Herdr App、Core 使用同一 Windows 用户，daemon 启动环境保留正确的 `USERNAME`。仅需编译时可停用后不带 Herdr 配置重新启用。 |
| `orch_node_credentials_failed` | 检查当前账号、目标工作区、节点登记和本机私有状态目录权限。不要复制其他机器的 `node.json`。 |
| `orch_welcome_timeout` | 执行器未及时收到 Welcome。检查目标控制面、网络和 WebSocket 连通性。 |
| `orch_node_exited` | 执行器未能启动或意外退出。核对平台、可执行文件运行权限和本机进程日志；退出不等于任务已完成。 |

## 调度、续期和退出

- 每台一个槽，只接受固定节点及其项目的 `build_test`，以及目标机显式授权的上述 Herdr 请求。受管 Otter 不开放 `orch_ask` 和 CLI 提问回退。Hub 强制审批，不接受重试、额外环境变量或凭据租约。人工交接占用时不可配对；已配对执行器的设备不可再走[人工交接](CLOUD_BUILDS.md)。
- Loom 约每 20 秒重新发布签名目录。自动计算要求目录小于 60 秒，设备启用且在线；下属设备还须有活动设备会话和空闲 Otter。受管设备的 `computeEpoch` 是计算授权的非秘密指纹，参与执行器身份计算。正常重启和升级不会轮换授权，撤销后重新启用才会分配新代次。配对、提交、审批和下发前都会复核，目录变旧不会把任务改派到别的机器。
- 本机首次收到 Welcome 后才保存项目授权。daemon 重启时仅为当前同账号、同目标与同绑定恢复，重新连接后复核已批准包；登记代次改变时重新隔离凭据并自动配对。更换绑定或发布者时需重新核查，不盲信旧授权。只有新鲜、已复核的签名目录新修订才续期；未续期的登记 5 分钟失效。无法恢复时检查 `status`、`compute-status`，重新 `connect` 并核对共享列表。
- `loom orch disable` 停止本机托管执行器并清除启动授权，等待 `disabled`；保留签名缓存、隔离的节点凭据及目录上行。停用前请核查在途任务。退出登录、上行被拒绝或 daemon 退出后，托管执行器停止；此机制不控制手动启动的节点。
- `loom orch unshare-all` 移除下属计算意愿并发布仅含本机的目录。`loom orch disconnect` 停止托管和中继并清除本地登记状态，不等同于撤销 NAccount 绑定；最后一份目录在计算新鲜期内仍可能有效。需要立即停止执行时在目标机撤销权限，核查已下发任务；撤回共享不会代为停止手工启动的进程。

## 本地联调

Windows x86_64 上准备同级 Loom、NAccount 和 Orchestrator 仓库、NAccount 服务端依赖、Rust、Git for Windows 的 OpenSSL、已构建的 Worker 与 Web，以及调试版 `loom`、`loom-daemon`、`orch-node`。从 Orchestrator 运行 `node .sba/tests/loom-three-repo-smoke.mjs`。独立 HTTPS 回环包站使用临时 CA 和独立签名密钥；只在调试版 daemon、隔离的回环发行方、精确回环端口下信任指定测试根，不改系统证书或控制面信任。检查真实 HTTPS 清单、Range 与完整字节，验证不受信证书、跳转、坏签名和错误摘要均不能触发配对。

联调还覆盖缓存、自动配对、错机拒绝、审批、`rustc` 目标文件逐字节回读、17 MiB ZIP、拒绝重用旧产物、升级忙碌保护、降级拒绝、故障回退、撤回共享、续期、停用和重启。默认使用合成 Herdr 控制端；加 `--release-upgrade` 要求另有内容不同的 `target/release/orch-node.exe`，加 `--isolated-core` 则使用独立真实 Core，核对两轮终端及宿主身份、释放与进程退出：

```powershell
node .sba/tests/loom-three-repo-smoke.mjs --release-upgrade --isolated-core (Get-Command hc.exe).Source
```

另有受管 Otter 模式。使用相邻 Otter 仓库未过滤的 `cargo nextest list` 生成含 `loom_compute::tests::joint_real_loom` 的 Windows 原生 lib 测试程序，再执行：

```powershell
node .sba/tests/loom-three-repo-smoke.mjs --otter-test-exe <绝对路径的原生测试程序.exe> --isolated-core (Get-Command hc.exe).Source
```

该模式在独立配置目录运行两个原生 Otter Rust 收包端和三个 `orch-node`，使用回环 HTTPS、临时签名源、合成设备登记与心跳和区分同机进程的测试标识。先检查同机重复与不支持的平台在下载前被拒绝，再检查一次下载、断传补发、重启免配对、升级失败回退、忙时延迟切换，以及离线撤销和重授权后的旧审批拒绝。全流程在三个目标上用 `rustc` 生成八份对象文件，逐份分片回传并逐字节比对。

默认用附加测试标记并再次探测的签名 PE 副本验证不同摘要升级；可改用 `--release-upgrade`。示例中的 `--isolated-core` 使用独立真实 Herdr Core，核对两轮终端地址、宿主 PID 和释放后的进程退出；省略该参数时使用合成 Core。两种方式均模拟桌面和模型，不验证托盘交互、真实模型、正式发布或三台物理机的网络隔离。

### 只派给一台 Otter

在上面的 `--otter-test-exe` 命令中去掉 `--isolated-core` 及其参数，加 `--otter-proof`。默认沿用单机测试身份。**跨物理机原生测试**另加 `--otter-ssh`，两端都用本次构建的同一个 Otter 原生 lib 测试程序。不要将桌面 `otter.exe` 作为 `--otter-test-exe` 传入；真实托盘另见下文。

1. PC2 使用已核对主机密钥的 Windows OpenSSH 别名、Python 3.10+ 和本地 MSVC Rust 工具链。新建仅允许本用户和 SYSTEM 写入的 `C:/Users/Public/nas_home/AI/GameEditor/linshi/orch-pair-<安装 ID>`，不得使用链接。将本仓库 `.sba/tests/loom-smoke-otter-peer.py` 和测试程序分别复制为 `peer.py`、`paired.exe`，对照 PC1 校验两个 SHA-256。安装 ID 和每次不同的运行 ID 均为 32 位小写十六进制随机串，可用 `[guid]::NewGuid().ToString('N')` 生成。
2. PC2 在该目录以**普通权限**启动专用接收器。`$sha` 为 PC1 上测试程序的 SHA-256 小写值，`$rustc` 是 PC2 上实际 `rustc.exe` 的 C 盘绝对路径。先确认同级新建的 `run-<运行 ID>/ready.json` 已出现，然后在 5 分钟内从 PC1 发起。

```powershell
# PC2（普通用户）
python.exe -I -B .\peer.py receive $run $sha $rustc paired
# PC1（Orchestrator 仓库）
node .sba/tests/loom-three-repo-smoke.mjs --otter-proof --otter-test-exe $testExe --otter-ssh $alias $computerName $installation $run
```

`paired` 使用受 DPAPI 保护的全新 Device 身份、项目授权持久化、回读和撤销。系统不允许持久化时该用例必须失败，不能自动降级。若只验收链路，须用新运行 ID，PC2 显式改为 `ephemeral`，PC1 同时加 `--otter-ephemeral`。该独立测试用例只在内存保留一次性身份与项目授权，不能用来证明托盘授权或重启恢复。两种模式都使用 PC2 原生设备登记、签名挑战、机器标识、心跳及计算 Worker，均不授予 Herdr。

默认 SSH 只把一个临时 Device HTTPS 端口反向转发到 PC2 回环地址，不能证明原生局域网直连。要验证直连，PC2 的启动方式不变，PC1 改用下列命令。`$pc1LanIp` 必须是 PC1 连接 PC2 所用网卡的私网 IPv4 地址，端口须空闲且在 1024–65535 内。仅在受信测试网络显式开启，不自动添加防火墙规则。

```powershell
node .sba/tests/loom-three-repo-smoke.mjs --otter-proof --otter-test-exe $testExe --otter-ssh $alias $computerName $installation $run --otter-lan $pc1LanIp 8766
```

直连只在隔离 Loom B 的手动审批、无预存请求且 LAN 已关闭时启用原生 Device 监听，使用仓库的 `Loom/target/debug/loom-daemon.exe` 及独立配置。两端通过真实 IP 核对 TLS 1.3、叶证书、Loom 身份和管理路由拒绝；PC2 绑定 SSH 连接对应的私网网卡，SSH 禁用所有端口转发。直连失败即中止，不回退到隧道。结束时恢复原 LAN 设置并回读确认已关闭。

两种传输均用 SSH 标准输入输出交换公开配置、测试源码和文件摘要，不开放管理、包站或 Hub 端口，不远程调用编译器。PC1 只批准与 PC2 本地登记 ID、机器名完全匹配的唯一待审批设备；签名执行包由 Loom 获取、经 Device 通道送达，再由 Otter 验签启动。直连的 `route.json` 还须有 `sshForwarding: false`、`lanClosed: true` 和本轮叶证书摘要。

Orch 只创建和批准一次固定节点的 `build_test`，禁用重试，不启用 Loom 本机计算。核对审批前无产物、审批后 COFF 中的随机挑战、主机名、任务号及首次执行标记，并将 Hub 逐片回读结果与执行机独立摘要比对。终端输出的 `dispatch-*` 目录中，`receipt.json` 记录执行结果，`route.json` 仅在执行端已退出、取消共享、断开且没有重复取包或本机配对后生成。两份回执需匹配同一任务、节点和设备。结束后核对 PC2 `result.json` 及进程退出，回收本次临时目录，不保留测试授权。

#### 排查持久配对

`Device identity store unavailable` 并不等同于 DPAPI 故障。可先在 PC2 同一普通桌面用户的 Windows PowerShell 中独立检查 `CurrentUser`。下列自检只处理 32 字节合成数据，不读写 Otter 身份、项目或凭据。

```powershell
Add-Type -AssemblyName System.Security
$sample = [byte[]](0..31)
$step = 'Protect'
try {
    $sealed = [Security.Cryptography.ProtectedData]::Protect($sample, $null, 'CurrentUser')
    $step = 'Unprotect'
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'CurrentUser')
    if (![Linq.Enumerable]::SequenceEqual($sample, $plain)) { throw 'Roundtrip mismatch' }
    'PASS CurrentUser DPAPI'
} catch {
    throw ('CurrentUser {0}: 0x{1:X8}' -f $step, $_.Exception.GetBaseException().HResult)
}
```

也可运行 `otter-media` 的 `device_identity::tests::actual_dpapi_roundtrip_is_randomized_and_corruption_fails_closed`，复核全新随机身份。若保护本身被拒绝，先恢复该用户环境，不切换到机器级保护、明文落盘或复制其他机器的身份。自检通过但配对仍失败时，检查本轮独立目录的创建、独占锁和原子写入。每次重验都用新运行 ID。

`paired` 和下述桌面模式还会在 PC2 退出时复核绑定的地址、证书与设备 ID、身份文件非空及计算授权已写回 `null`。只有 PC2 回执与原设备匹配，PC1 才在 `route.json` 写入 `persistedIdentity: true` 和 `localGrantRevoked: true`。两端应同步使用同一版 `peer.py`。这不代表已验证桌面重启。

#### 自动跨机验收（首选）

**日常退出不需要撤权。** 退出停止本次执行，原设备重启应恢复已有授权。撤权是另一项反向测试：设备仍在线、Loom 仍共享，重启后也不应再提供计算。

沿用上述 PC1 联调依赖和受信 LAN 配置。PC2 登录普通用户，准备本地 `pythonw.exe`、`rustc.exe`、可用的交互式计划任务及已核对主机密钥的 SSH 别名。PC1 使用当前 Otter `native/target/debug/deps/otter_native-<hash>.exe` 测试二进制（含 ignored `joint_desktop_loom`），在 Orchestrator 仓库运行：

清空临时文件后无需找回旧目录。两端只需存在空的本地 `C:/Users/Public/nas_home/AI/GameEditor/linshi` 目录（不可为链接）。PC1 将四个源码仓库放在同一父目录，按 [README](../README.md#本地离线合同与生命周期验证) 准备 Worker 和 `.sba` 依赖。首次运行或更新源码后，在 Orchestrator 根目录构建；从本次 Cargo 输出取路径，避免选到旧测试程序：

```powershell
cargo build --locked -p orch-node --bin orch-node
if ($LASTEXITCODE) { throw 'orch-node build failed' }
Push-Location ../Loom
try {
    cargo build --locked -p loom-cli -p loom-daemon --bins
    if ($LASTEXITCODE) { throw 'Loom build failed' }
} finally { Pop-Location }
Push-Location ../Otter
try {
    $messages = cargo test --locked --manifest-path native/Cargo.toml -p otter-native --lib --no-run --message-format=json
    if ($LASTEXITCODE) { throw 'Otter libtest build failed' }
    $tests = @($messages | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object {
        $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'otter_native' -and $_.profile.test -and $_.executable
    })
    if ($tests.Count -ne 1) { throw 'expected exactly one Otter libtest' }
    $testExe = $tests[0].executable
} finally { Pop-Location }
```

设置 `$alias`（PC2 的 SSH 别名）、`$computerName`（PC2 的 `COMPUTERNAME`）、`$pc1LanIp`（PC1 的内网 IPv4）和 `$pc2Rustc`（PC2 上 `rustup which rustc` 返回的绝对路径）。下列命令会真实派发一次任务：

```powershell
./.sba/tests/Invoke-OtterNativeUi.ps1 -Peer $alias -Computer $computerName -LanIp $pc1LanIp -TestExe $testExe -PeerRustc $pc2Rustc
```

入口每次从本仓库的 [接收器源码](../.sba/tests/loom-smoke-otter-peer.py) 创建 PC2 副本；[编排入口](../.sba/tests/loom-three-repo-smoke.mjs) 和 [桌面验收步骤](../.sba/tests/loom-smoke-otter-desktop.mjs) 也在本仓库。原生夹具位于 Otter 的 `native/src/desktop/application_loom_compute_joint.rs`。临时证书、隔离配置、产物和回执均非下一次运行的输入，不要把它们提交到 Git。

每次使用新的 PC2 私有目录和一次性普通用户任务，校验传输摘要后在独立 Win32 桌面操作测试实例。测试只模拟文件夹选择与确认，仅允许本轮空 `projects/build` 的父目录；SSH 不写授权。跨过首次 60 秒目录租约后授权，正常退出并重启，验证同一设备自动恢复，实派一次编译；再撤权、重启并连续观察至少 40 秒。以同一任务的 `receipt.json`、`route.json.nativeUi` 和接收端退出核验为准。中断先核对是否已派发，不重放、不复用旧配置。这不是成品托盘、系统选择器或鼠标交互验收。

#### 真实托盘（可选，需本人）

仅在 PC2 本人方便操作且没有其他 Otter 运行时执行。沿用上面的独立安装 ID 目录、`peer.py` 校验及全新运行 ID。将已核对来源和摘要、带 Loom 计算功能的完整候选包解压至同级 `desktop/`，不替换正式安装。两端独立核对 `desktop/otter.exe`、`desktop/otter_live_hover_hook.dll` 的 SHA-256；`$exeSha` 和 `$dllSha` 为对应的 64 位小写十六进制值。只允许原生 LAN，不传 `--otter-test-exe` 或 `--otter-ephemeral`。

```powershell
# PC2：本人在安装 ID 目录的普通交互控制台运行，保留窗口
python.exe -I -B .\peer.py desktop $run $exeSha $dllSha $rustc
# PC1：看到 PC2 提示等待直连后，在 Orchestrator 仓库运行
node .sba/tests/loom-three-repo-smoke.mjs --otter-proof --otter-ssh $alias $computerName $installation $run --otter-lan $pc1LanIp 8766 --otter-desktop $exeSha $dllSha
```

PC2 引导程序只预置本次公开连接信息，隔离工作目录、用户配置和本机 Loom 发现；系统快捷键与托盘仍共用桌面。SSH 只同步固定步骤，不能点击、创建或修改本地授权。按 PC2 窗口提示逐步操作，首次选择项目并授权限时 10 分钟，后续每次操作限时约 3 分钟。中止时引导窗口最多再保留 3 分钟，等待本人退出，不强杀托盘：

1. 首次连接只批准 Device 并共享，确认还没有执行器和取包。本人从托盘「Loom · Orch 计算」选择「允许安装签名组件并编译、测试项目…」，只选窗口显示的 `run-<运行 ID>\projects`，不是 `build`，不选个人项目、不授权 Herdr。核对地址后点「授权此 Loom」。
2. 按提示从托盘「退出」，**不是断开**。PC1 确认离线后，引导程序在原配置下重新启动。核对同一身份、新一代心跳、授权恢复、无重配或重复下载，才派发一次编译并比对回传。
3. 按提示「撤销计算权限」，先保持在线；收到下一条提示再「退出」。第二次自动重启后保持 Loom 共享和设备心跳，连续观察至少 40 秒，不能恢复计算执行器。最后按提示第三次「退出」。

以 `route.json` 的 `desktop` 字段、三次正常退出、两次换代、授权恢复及撤权后无执行器为验收证据，不能只看任务成功或 lib 测试。中止时如测试版仍运行，可直接从托盘退出；核对两端已停止、已取消共享并关闭测试监听，不复用该隔离配置。
