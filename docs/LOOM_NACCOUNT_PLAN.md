# NAccount、Orchestrator、Loom 与 Otter 跨项目开发计划

创建：2026-11-27；更新：2026-12-29。**所有 Loom 下属受管设备统一通过 Otter 接入**，设备接入与截图/Live 媒体流解耦。现已打通 NAccount 绑定与撤销复核、Loom 自动登记与共享目录投影、Loom 本机和 Windows x86_64 受管 Otter 的按需计算。方案 C 已通过单机隔离联调；使用方法、授权边界和复测命令见[计算接入指南](LOOM_COMPUTE.md)。Linux 和无头版 Otter 仍属后续计划。

本文件是跨仓协作的计划入口，已实现与验证边界见第 10 节。未替换用户运行实例、生产配置或业务数据；源码调查和本地测试不替代真实账号联调或发布验收。

## 1. 已确认的产品目标

- NAccount 是身份、资源归属与用户隔离边界。每个 NAccount 拥有自己的逻辑 Orch 空间，不要求每人单独部署服务。
- Loom 是独立可用的个人/局域网管理器，管理自身及其下属设备、应用、工具与域内执行。
- 设备接入统一为**必须通过 Otter 接入**：每台 Loom 下属受管设备都须安装并运行 Otter 作为唯一常驻接入客户端，不再新增或维护“无 Otter 远程配置接入设备”的旁路模式，避免双轨身份合并、通道冲突与半态探测维护灾难。远程 MCP 服务归属 Loom MCP Hub，不充当受管设备。
- Otter 保持截图、Live 和桌面工具定位，同时作为所在设备接入 Loom 的统一常驻入口；设备只安装 Otter 即可连接另一台设备上的 Loom，不要求本机再运行 Loom。保留**设备接入与截图/Live 媒体流解耦**：未启动截图/Live 时设备同样可在线，后续将推出 Linux 版 Otter 以及去除截图功能的无头服务器版 Otter，复用同一套 Otter 连接协议与能力上报机制。
- Otter 连接获准后，Loom 能登记该设备及 Otter 应用会话，展示实际在线状态和授权能力；再由 Loom 将允许公开的设备资源提供给 Orch。
- Orch 管理多个 Loom。每个 Loom 同时表现为可展开的资源域和可以接收目标的 Agent。
- Orch 支持两种执行方式：委托 Loom 自主协调；指定 Loom 下具体设备与动作，由 Loom 授权并中转。
- 同一 NAccount 登录 Orch 和任意 Loom 后自动登记、发现与配对，不再要求常规手动输入配对码。
- 在某个 Loom 登录并绑定到 NAccount 的共享互联网账号，可由同一 NAccount 的其他 Loom 和 Orch 使用。
- 互联网账号的登录入口、账号归属、实际执行位置是三个不同概念；源 Loom 不应成为可迁移共享授权的永久在线依赖。
- 不同 NAccount 的设备、连接、账号、任务、产物与审计必须隔离。邮件、昵称、IP 相同不表示同一用户或设备。

首版不做任意层级递归管理、跨用户团队共享、任意第三方 Orch 自动信任或通用浏览器 Cookie 克隆。保留现有单机和直连工作节点模式。

## 2. 本次核实范围

| 项目 | 本机路径与基线 | 本次工作树状态 |
| --- | --- | --- |
| Orchestrator | `C:/Users/Public/Project/Orchestrator`，HEAD `7ffa1fc` | 已有 NAccount、界面及其他未提交变更 |
| Loom | `C:/Users/Public/Project/Loom`，HEAD `d76c71f` | 设备、设置、界面等大量未提交变更 |
| Otter | `C:/Users/Public/Project/Otter`，HEAD `3e8e2901` | 截图、编辑、连接、设备授权等大量未提交变更；本轮仅只读核对相关路径 |
| NAccount 主仓 | `C:/Users/Public/nas_home/NAccount`，HEAD `366d0eb` | `AGENTS.md` 有已有变更 |
| NAccount 业务源码 | `NAccount/melody-auth`，`naccount/main`，HEAD `13e7943` | 调查时工作树干净，独立且被主仓忽略 |

上述是本地源码快照，不证明这些版本均已上线。实施前重新检查负责路径、工作树和活跃编辑者，不覆盖已有修改。

### 可复用基础与缺口

| 领域 | 已核实的基础 | 本次需要补齐 |
| --- | --- | --- |
| NAccount 身份 | OIDC/PKCE、跨应用 SSO、`userinfo.sub = user.authId`、`securityVersion` | Loom 实例绑定、受众明确的登记授权、服务发现和撤销联动 |
| NAccount 社交账号 | Google/GitHub 登录身份绑定 | 业务账号连接与共享金库；现有绑定不能代替业务 API 授权 |
| Orch 用户空间 | Cloudflare `AccountHub`，按 `(issuer, sub)` 隔离 | Loom 自动接入与层级资源域；Native 当前仍是单 Hub 管理令牌模式 |
| Orch 执行 | 扁平 node、DAG、审批、任务和 WebSocket 会话 fencing | 两种 Loom 任务协议、执行 attempt、异步回执、取消确认和失联对账 |
| Orch 账号池 | 加密存储、配额、冷却及租约 | NAccount 权威账号引用、真正的供应商授权、受众与撤销；清理敏感响应边界 |
| Loom 运行 | 设备目录、MCP scope、Art/Capability/workflow、终端 relay、durable runs | 登录驱动的上行连接、共享账号消费、受控开放目标执行循环 |
| Loom Cloud Relay | 配置、状态及本地 MCP 路由 | 云传输尚未实现，不能将配置成功视作联网成功 |
| Otter 设备接入 | 本地/远端 Loom 连接、设备公钥注册、Device session、续期/撤销与 Live 授权底座 | 明确 Host/应用会话/能力登记，接入新资源域与云归属规则；不能把已连接解释为整机任意控制 |

重要证据入口，路径相对各自仓库：

- NAccount：`melody-auth/server/src/services/user.ts`、`services/jwt.ts`、`services/session.ts`、`services/accountEpoch.ts`、`services/oauth.ts`。
- NAccount：`services/accountSocial.ts` 只返回并保存 provider subject/label；`models/socialIdentity.ts` 与 `migrations/sqlite/0047_naccount_social_identity.sql` 没有业务 refresh token 金库。
- Orch：`apps/orch-cf-worker/account/{identity,session,workspace,entry}.mjs`、`docs/NACCOUNT.md`。
- Orch：`crates/orch-protocol/src/lib.rs`、`crates/orch-engine/src/{nodes,tasks,dispatch,mcp,resources,staging}.rs`。
- Orch：`crates/orch-drivers/src/lib.rs` 的 Loom HTTP 分支把 2xx 当完成，没有远端执行的查询/取消闭环。
- Loom：`apps/daemon/src/naccount/`、`cloud_relay.rs`、`runtime/device_hierarchy_routes.rs`、`runtime/mcp_share_handlers.rs`、`terminal_relay.rs`。
- Loom：`crates/loom_durable`、`loom_workflow_runtime`、`loom_security`；设备目录中的静态就绪字段不能证明真实 Agent 可用。
- Otter：`docs/features/LOOM_CONNECTION.md`、`native/src/device_pairing.rs`、`loom_remote_connection.rs`、`loom_local_connection.rs`、`device_session_client.rs`、`device_authorization_lease.rs`。
- Otter 当前首次远端连接已调用 `/v1/otter/connections/request` 并保存 `deviceId`，随后请求签名 Device session；因此不是从零增加一套注册，而是完善现有接入链的设备语义与上层资源映射。

## 3. 四项目职责与权威数据

| 责任 | 权威 owner | 其他项目如何使用 |
| --- | --- | --- |
| 用户身份、登录安全与应用授权 | NAccount | 各应用用自己的注册客户端登录，不共用 client secret 或浏览器会话 |
| 用户与 Loom 实例绑定、可信 Orch 接入地址 | NAccount | Orch 读取归属，Loom 获取受限登记授权；客户端不得自报 owner 获得权限 |
| 共享互联网账号、根授权、连接状态与撤销 | NAccount 的资源连接模块 | Loom/Orch 同步元数据，按需获取受限使用权，不维护另一份权威根凭据 |
| 用户编排空间、跨 Loom 任务与全局依赖 | Orch | 展示资源域，协调委托和精细任务，汇总实际执行结果 |
| 下属设备目录、能力验证、在线状态、本地授权和资源占用 | Loom | 统一承接 Otter 接入的受管设备，仅向 Orch 发布允许暴露的设备与能力；外部远程 MCP 归属 MCP Hub，不充当受管设备 |
| 统一常驻设备接入、屏幕采集、Live、桌面能力（桌面版）与本地确认 | Otter | 作为每台下属设备的必需接入端向选定且可信的 Loom 登记，按实际版本上报能力（含未来的 Linux 版及无截图无头服务器版），接受权限范围内请求并回传真实结果 |
| 本域任务执行、工具调用及执行证据 | Loom/实际执行器 | 回传执行 ID、进度、结果和产物；不能只回“已收到” |

NAccount 的资源连接模块与认证核心按职责分文件/模块，首版复用现有服务部署，不另建新项目或复制整套 Orch vault。Otter 是已有的第四个项目和唯一下属设备常驻接入端，不另建通用设备客户端或无 Otter 远程设备接入通道来替代它。
NAccount 不接管设备高频心跳、任务日志、屏幕流和构建产物。连接在线状态由 Orch、设备在线状态由 Loom 负责。
跨仓通过版本化 wire 契约联调，不直接引用另一仓库的源码路径，也不合并四个仓库。
Loom 现有 Platform projection 的 `/v1/account/*` 设备身份与 NAccount OAuth 身份是两套契约，不能直接合并或互相冒充。
既有手动信任的跨账号 LAN peer 不因新架构自动删除，但不得被导出成当前 NAccount 拥有的资源，或借此向 Orch 传递第三方设备/账号权限；首版云目录只导出可核实本主体归属的资源。

## 4. 核心契约草案

### 4.1 身份与自动配对

建议最小对象：

- `Principal`：经过验证的 `issuer + sub`。NAccount 内部仍可使用自身 user ID，不让外部调用者指定。
- `LoomBinding`：主体、稳定 `loom_id`、安装实例公钥、绑定版本、状态与撤销信息。不得用 hostname/IP 作为身份。
- `OrchEndpoint`：受信服务实例与入口；首版每个主体关联一个逻辑 Orch 空间，多个 Loom 归入同一空间。
- `EnrollmentGrant`：短期、一次性、限定目标 Orch 和 Loom 实例的登记票据；带到期、唯一消费标识及必要权限。

流程：

1. Loom 使用自己的 NAccount client 完成系统浏览器/托管页面登录，校验交易和可信用户身份。
2. 本次登录明确显示绑定对象与默认共享范围；同账号不再引入单独配对码，敏感能力仍可另行授权。
3. NAccount 根据已认证主体创建或恢复该安装实例绑定，签发绑定目标服务和实例公钥的登记授权。
4. Loom 向可信 Orch 地址出站连接，证明持有实例私钥；Orch 验证并原子消费票据，进入对应 `AccountHub`。
5. 建立可撤销、可续期的实例会话并同步资源目录。浏览器 Cookie 不作 daemon 长连接凭据。
6. 重连恢复原 `loom_id`，使用新的连接代际；旧连接、旧票据和迟到回执不能覆盖新连接。

登录不是“接受任意应用拿着任意 NAccount token 接管设备”。新资源接口须限定合法客户端、scope、令牌用途和受众，拒绝服务令牌冒充用户、冒充登录及跨主体绑定。
当前 access token 结构不能直接假定已包含新服务需要的 `aud`；新增票据/资源授权必须有独立、可测试的用途校验。
一次性消费、解绑及占用权变更使用权威存储的原子操作，不依赖客户端去重或最终一致缓存判断。

状态分开表示：已登录、已绑定、上行已连接、资源目录有效、目标可执行。任何一项失败都不能由其他状态替代。
可信入口来自配置或已认证服务目录，不跟随任意客户端提供的 URL 或携带凭据的重定向。

### 4.2 共享互联网账号

新增 `ExternalConnection`，与 `SocialIdentity` 分开：

- 记录 owner、provider、外部账号稳定标识、显示名称、授权 scope、原 provider OAuth client、凭据种类、版本和可用状态。
- 同一 provider 可以存在多个业务账号；去重按主体与供应商账号/授权身份判断，不按邮箱合并。
- 根凭据在 NAccount 资源连接模块加密托管；密钥与数据库分离，备份恢复同时覆盖密文、密钥版本和撤销状态。
- Loom/Orch 同步账号元数据与授权引用。使用时申请绑定调用端、目标资源、任务/执行、scope、到期的使用授权。
- 优先由 broker 刷新根授权、提供短期 provider access token 或执行受控调用；没有短期凭据的 provider 才按明确策略处理长期秘密，不伪装成短期租约。
- 自签业务租约不是供应商认可的 token。必须由真正消费该租约的 broker 兑换/代理，或返回真实可用的 provider 凭据。
- 供应商 token 不一定支持我们想要的逐任务缩权；不能把本地租约 scope 当成已限制了供应商 token 的实际权限。

在 Loom 发起的新登录：使用共享连接的 provider 授权流程，成功后发布到 NAccount，再同步到其他端。
既有 Loom/Orch 本地凭据：显式选择绑定/import，保留原来源、provider client 与 scope；可迁移才导入，不能迁移则提示重新授权，不静默复制浏览器 Cookie、DPAPI 文件或整个本地凭据库。
仅本地账号继续可用，不因升级自动上云；用户选择的共享账号默认向同一 NAccount 已绑定端提供允许的能力，可禁用某端使用。

同步使用版本/游标和删除墓碑，断线后按权威状态对账。账号撤销不通过“从列表删一行”实现。
refresh token 刷新统一协调，防止多个 Loom 同时刷新导致覆盖或旋转冲突；超时后核对状态，不盲目重放授权码兑换。
云端停用共享授权后停止新签发，并规定已发凭据/离线缓存的最长有效窗口；不能承诺已泄露的 provider token 立即失效。

### 4.3 资源域与执行协议

最小资源引用：`loom_id + resource_id + capability`，并携带目录 revision 和有效性。
资源目录必须包含 Loom 自身，设备下可继续展示应用/执行器；共享互联网账号按引用关联，不重复计作每个 Loom 私有账号。
设备可见、在线、已授权、执行器就绪、资源空闲分别报告，受限能力不因同账号而自动开放。

任务目标显式区分：

- `direct_node`：保留现有 `orch-node` 执行路径。
- `loom_delegated`：目标、验收条件、预算、截止时间和允许资源集合交给 Loom，由 Loom 制订并调整计划。
- `loom_directed`：Orch 指定 Loom、设备、能力与输入，Loom 校验并执行；不能擅自换到其他设备。

新执行记录关联 `task_id`、`execution_id`、attempt、幂等键、控制代际和事件游标。
协议必须区分接受、运行、等待审批、取消请求、取消确认及最终结果；HTTP 202/200 不是目标完成证据。
取消需要下游确认与资源清理回执。失联时保留“状态未知/待对账”，不立即把有副作用的任务重投其他节点。
重试前按稳定执行 ID 查询既有执行；真实外部副作用需要业务幂等，协议不承诺任意动作 exactly-once。

同一设备/工作区/桌面会话的冲突任务共享资源占用与 fencing 规则，不把整个 Loom 锁成全局串行。
委托转精细控制必须显式暂停、交接或停止原执行；同一目标不能同时由两个规划者控制。
同一物理设备若同时以 direct node 和 Loom 子设备出现，必须核实统一资源身份并选定控制路径；首版不能证明互斥时禁止双入口同时写入，不按名称猜测是同一设备。

### 4.4 退出、撤销、换号与离线

- Orch 浏览器退出：结束该浏览器会话，默认不停止后台任务，也不解绑所有 Loom。
- Loom 退出 NAccount/切换用户：停止旧主体云访问和接收新任务，撤销或结束本实例会话，隔离旧主体缓存。
- 旧主体已运行任务保持原 owner，按明确取消/收尾策略处理，不能迁移给新用户；本地独立任务和设备数据不随换号删除。
- 新用户登录同一安装实例不自动继承旧用户的共享账号、云任务或对外设备授权。
- 退出/撤销还要失效旧主体的 MCP 常驻连接、共享凭据缓存和授权代际，不能只清除 OAuth token；普通本机授权不混作云授权。
- 全局停用用户、解绑 Loom、撤销单个互联网连接是不同操作，分别传播和审计。
- 离线仍允许 Loom 原有本地功能；云任务是否继续由执行前授权约定，不把离线误判为授权无限期有效。

### 4.5 设备接入：统一通过 Otter 接入

预期资源关系：所有 Loom 下属受管设备统一通过常驻 **Otter** 接入，取消无 Otter 远程设备接入通道；每台设备只维护单一设备身份与 Otter 会话通道：

```text
NAccount：用户身份与共享资源归属
└── Orch：该用户的编排空间
    └── Loom：已绑定的资源域
        └── Host Device：稳定设备身份与资源
            └── Otter Session（必需）：当前应用会话与按版本/授权上报的能力
```

统一接入原则与未来平台演进：

- **必须通过 Otter 接入**：每台 Loom 下属受管设备都须安装并运行 Otter 作为唯一常驻接入客户端，不再维护第二条“无 Otter 远程配置接入设备”的旁路通道。远程 MCP 服务留在 Loom 的 MCP Hub 中作为外部工具服务管理，不充当受管设备。
- **Linux 与无头服务器演进**：暂不针对 Linux/NAS/无头服务器另建无 Otter 协议；后续推出 **Linux 版 Otter** 以及**去除截图功能的无头服务器版 Otter**，沿用同一套 Otter 设备公钥、Device session、活跃租约与能力上报协议（无头版仅不上报截图/Live 能力）。

Otter 接入及执行边界：

- Otter 主动连接选定 Loom，复用现有 TLS、Loom ID 校验、设备密钥和 Device session，不额外暴露一个无约束的远程管理端口。
- **设备接入与截图/Live 媒体流解耦**：设备注册和在线状态不依赖正在进行截图、投射或 Live 传输；Otter 正常驻留且连接有效时即可报告设备在线，停止 Live 不应删除设备。
- 分开记录稳定设备关联、Otter 安装/配置身份、当前应用会话与连接代际。现有配置目录中的密钥不能无条件当作跨重装、跨系统用户的物理主机身份证明。
- 首次登记上报实际实现的能力及版本，并按 Loom 策略审批。读取截图、Live 查看、输入控制、Art 执行和设置修改各有授权；设备已登记不等于这些能力全部开放（无头版 Otter 天然不具备截图/Live 能力）。
- Orch 的精细操作路径为 `Orch → Loom → Otter`，委托路径由 Loom 自行协调。两种执行模式都受目标设备的权限、取消与确认约束；经 Otter 执行时仍遵守其本地限制，不允许上层提升设备权限。
- 首版不因安装 Otter 就授予任意 shell、文件系统、管理员权限或整机接管；需要新能力时单独定义执行器与授权契约。
- 不强制 Otter 再登录 NAccount 才能连接局域网 Loom。设备接入信任与 Loom 的云账号绑定是两层：本地接入可独立工作，导出到 Orch 需要明确的资源共享授权，连接到某人的 Loom 不自动证明设备属于其 NAccount。
- Loom 更换 NAccount、Otter 切换 Loom、设备被撤销时，旧云访问授权和应用会话必须失效；不能重用旧 `deviceId` 或自动重新注册来绕过撤销。
- Otter 退出后，该设备 Otter 执行通道不再可用，报告应用离线/能力不可用，不能据此推断整台物理机已关机；设备条目与绑定按策略保留。
- 保留当前普通权限下的 Loom/投射边界；管理员截图模式不因新增设备登记而自动开放远程控制。
- 控制消息、能力目录与媒体传输分开。登记和心跳不能隐式启动截图或上传屏幕；原 PNG/Live 路径保持独立权限、容量及生命周期。

界面应在 Otter 显示连接目标、待审批/已连接状态、已开放能力与断开入口；Loom 展示受管设备及 Otter 会话状态与停用/撤销入口；Orch 展示来源 Loom 与各设备的真实能力及在线状态。
Otter 首版延续单个选定 Loom 的连接模型，不顺手加入多 Loom 同时控制同一桌面；这不限制 Loom 自身管理多个下属设备。

### 4.6 家庭设备的 Orch 计算能力包（方案 C）

当前实现：[本机与受管 Otter 操作说明](LOOM_COMPUTE.md)。Loom 可从本机桌面设置或 CLI 批量启用、更新、停用下属设备，复用签名包缓存。Windows x86_64 Otter 在本地授权后，使用现有 Device HTTPS 会话收包、独立验签和托管子进程。Loom 持有 Hub 凭据并中继任务、状态、产物及可选 Herdr 请求；手工配对仅保留命令兼容路径。生产签名源、真实桌面与物理三机仍须单独验收，不能以隔离测试代替整个 M3。

`orch-node` 是按需安装的执行组件，不随 Otter 或 Loom 基础包捆绑。用户在目标机授权项目范围，再在 Loom 选择设备并启用「Orch 计算」后，Loom 负责分发和版本管理，不要求逐机下载安装、输入 Orch 配对码或配置开机服务。仅接入 Loom、查看设备或收到未授权任务都不触发安装。[手工配对](LOOM_COMPUTE.md)仅供已有直连节点兼容，不与受管模式混用；自有 VPS 等独立节点仍可使用 `direct_node`。

- **Orch** 发布分平台的签名执行组件，提供编译测试、工作区与产物管理、Herdr Agent 会话管理等能力。按需交付不意味着只保留编译命令。工具链和 Herdr 的可用性分别探测，不因装包而假定齐备。
- **Loom 统一下载并内网分发**。首次安装、补装和升级均由 Loom 选择匹配系统与架构的版本，复用现有下载引擎获取、校验并缓存签名包。同一版本、平台和摘要的包只需下载一次。Loom 通过与目标 Otter 已建立的授权内网连接直接发送包内容和签名清单，不下发下载地址或仓库凭据。传输中断由 Loom 从有效缓存重发。
- **Otter 只接收和安装**。设备侧复用的是内网收包、独立核验发布者、签名、摘要、目标和协议兼容性、本地安装及结果回报流程。不在 Otter 中新增下载器、查询发布源或在传输失败时回退到公网下载。未收全或校验失败的包不得启用。
- **目标设备本地执行**。Otter 按需启动已安装的执行组件，任务与回执走 `Orch ↔ Loom ↔ Otter ↔ 执行组件`，不增加第二条常驻公网连接。Loom 本机直接使用已校验的本地包，由本地宿主管理。同机 Otter 与 Loom 只启用一个执行实例、计算一份容量。不能确认同机身份时不开放双入口并发写入。
- **授权** 区分包安装、计算共享、允许的工作区和具体操作。首次启用时确认范围，重连和同权限升级不重复确认；扩权另行授权。普通能力包权限不能作为执行程序、管理 Agent 或控制整机的授权。撤销后停止新任务和自动补装，在途任务按第 4.3 节对账。
- **就绪与恢复** 设备在线不等于可调度。缺包、安装中、需更新 Otter、校验失败和已就绪分别上报；仅实际就绪且授权有效时报告可用容量。离线设备重连后先复核启用意愿和授权。升级不打断运行中的任务，新版本健康检查失败保留仍受信且兼容的旧版，否则停用。

M3 分发验收：三台同平台电脑只预装 Otter，其中一台兼任 Loom。另两台仅可访问局域网，仍能完成首次安装和升级。每个版本从空缓存开始，发布源只向 Loom 传输一份完整包；中断其中一台的内网传输后，验证该机不启用残包，恢复后由 Loom 使用缓存补发，其他设备不受影响。

M3 执行验收：批量启用后只出现三个计算目标；分别在指定电脑完成编译并回收产物，在具备 Herdr 的设备上启动及续接同一 Agent 会话。验证重启免配对、离线后撤销不补装、错误平台或被篡改的包不执行、更新失败可恢复，且任务不回落到 Loom 本机。仅在 Loom 安装普通能力包或用三个独立直连节点不能替代此验收。

## 5. 分阶段实施与退出条件

每阶段交付相关界面、后端、协议和测试，不攒成“后台都完成后再补前端”。M0/M1 正在实施，以下退出条件尚未全部满足。

| 阶段 | 跨仓工作 | 可观察退出条件 |
| --- | --- | --- |
| M0 契约与保护基线 | 固定 owner、安装身份、授权用途、账号连接、统一 Otter 设备会话与能力目录、两种执行模式和版本协商；保留旧行为测试 | 四仓按负责边界消费同一版契约 fixture；明确统一走 Otter 接入与能力授权边界；旧协议/旧数据的兼容与拒绝行为明确 |
| M1 同账号自动接入与设备登记 | NAccount 绑定/票据/入口；Loom 登录与上行连接；Otter 到 Loom 的设备登记与能力上报；Orch 域与设备树 | 证明仅安装 Otter 的设备可获准接入并出现在 Loom/Orch 树中；Loom 同账号免配对码，设备无需启动截图/Live 即可在线；用户 B 无法接管 |
| M2 共享互联网账号 | NAccount 连接模块与 broker；Loom 添加/消费；Orch 账号引用与租约 | 一个 Loom 授权后另一 Loom 和 Orch 均完成同一账号的真实最小业务调用；源 Loom 离线仍可使用；撤销可测 |
| M3 精细设备控制 | Orch 定向任务；Loom 受控转发；Otter 授权能力执行；执行 ID、幂等、资源占用、回执及取消对账 | 经 Otter 在指定设备完成真实授权动作，能查结果/产物；缺失能力明确拒绝；失联、取消和重复投递不伪造成功、不静默换目标 |
| M4 Loom 自主接目标 | Loom 有界 Agent 循环复用现有 Art/MCP/Capability/workflow；Orch 委托和结果验收 | 仅给目标与约束，Loom 自行选工具/设备、观察执行结果并验证目标；包含一次受控失败恢复或重规划 |
| M5 完整验收与发布准备 | 多用户/多 Loom/跨网联调、升级回滚、正式客户端配置和部署入口 | 同源版本通过集成和真实业务验收；备份/恢复/混合版本有证据；获得发布授权后才上线 |

开发先从 M0/M1 开始，不先扩建账号供应商列表，也不把开放目标直接包装为一次 `ai.chat` 调用冒充 Agent。
M2 先选一个支持授权共享的 provider 做纵向闭环；默认候选为 Google Drive 的最小读取场景，具体 scopes、provider client 与真实测试账号在该切片开始前核实。
M3 首个真实动作优先无破坏性的读取/探针；具备完整生命周期后才扩到有写入副作用的操作。
M4 的 Agent 必须有工具白名单、资源范围、最大步骤/费用/时间、取消、审批和可验证产物；模型文本自称完成不能作为成功判定。

### 建议修改位置与模块边界

- NAccount：在 `melody-auth/server/src/` 为实例绑定、授权票据、资源连接和 broker 分设责任模块，配套 SQLite 迁移及现有 API/账号中心测试；不继续把业务加进大型通用 `services/user.ts`。
- NAccount：声明新的稳定 patch topic；是否提供 PostgreSQL 等价实现需按实际发布范围决定，未实现的后端明确不支持而非静默绕过。
- Orch：在 `orch-protocol` 拆出域/执行契约；`orch-engine` 增加域登记、事件对账和受限账号引用；Native/Edge 只做适配。
- Orch：复用已有 `AccountHub` 与节点传输基础，不要求 Loom 再启动一个独立 `orch-node` 才能登录接入；提取确有必要复用的客户端传输，不复制整个宿主。
- Loom：独立的上行连接/目录发布模块；扩展 NAccount 状态机和凭据存储；新建委托入口连接既有运行时和 durable store。
- Loom：设备目录统一承接 Otter 接入记录（不维护无 Otter 远程设备旁路）；远程 MCP 保持在 MCP Hub 内独立管理。
- Loom：Agent 执行循环保持在独立执行模块/现有 Framework 责任边界，不把整个推理循环塞进 HTTP 路由；是否新增 crate 以职责和依赖关系决定。
- Otter：复用 `device_identity`、`device_pairing`、`device_session_client`、`loom_*connection` 和 `device_authorization_*`；新增能力报告/设备会话契约在独立模块实现，桌面宿主只接入状态与用户确认。
- Otter/Loom：设备接入 wire 由 Loom 的设备协议维护，Orch 消费 Loom 导出的资源契约；不把 Orch 内部调度对象直接灌入 Otter。
- 界面延续四个项目现有设计，按阶段增加“我的 Loom/资源树/共享账号/任务详情”及 Otter 连接状态，不做无关 UI 重构。

## 6. 开发前必须处理的具体门槛

1. Loom 的 NAccount 凭据持久化目前 Windows 使用 DPAPI，非 Windows 路径拒绝保存。普通凭据的非 Windows base64 文件也不等于加密金库。服务器版安全存储必须单列完成，不能降级明文来让登录“可用”。
   当前回调固定为 `http://127.0.0.1:8765/v1/naccount/callback`，远程 Web 浏览器的 localhost 不是远程 daemon。远程登录要单独的浏览器交易与 daemon 绑定证明/回传流程，不能仅放宽 origin 检查或将 token 放进回调 URL。
   Loom 现有登录状态还需补 token 到期、后台刷新、并发保护和状态失效，不能根据 token 字符串非空判断永久登录。
2. 当前 Orch Loom driver 仅按 HTTP 状态结束任务；新协议不得复用该成功判定，旧 `AppAction` 语义应通过版本/适配明确保留或迁移。
3. Orch 当前取消终态先于执行端确认，连接断开会重路由；必须补执行代际与对账，连接 fencing 不等于物理执行已停止。
4. Orch 当前部分 REST task detail 直接返回完整记录，`granted_leases` 含凭据值的记录可被序列化持久化。接入共享账号前统一公有 DTO、日志和证据脱敏，执行时秘密通过受限通道交付。
5. 当前 NAccount refresh 处理并非完整的新实例会话安全方案；对新增长期在线客户端明确续期、重放保护与撤销协议，不把既有 bearer 延期当作已具备设备绑定。
6. NAccount 用户中心现有账号管理 API 绑定门户 client；不能让 Loom/Orch 冒用门户 client，新增能力走各自已授权的专用接口和 scope。
7. Orch 当前 `.sba` 拒绝普通 `update/preview`。上线前必须补受控升级、数据保全与恢复路径，不能拿首次部署覆盖现有实例。
8. Loom 现有 workflow/DAG 并不自动提供目标规划；调用链需要贯穿总 deadline 与 cancellation。durable run 重启恢复当前将运行中任务标为 `daemon_restarted` 失败，不应承诺无条件断点续跑。

## 7. 验证矩阵

| 场景 | 必须证明的结果 |
| --- | --- |
| 两个 NAccount、相同显示名/项目名 | 设备、账号、任务、产物和事件完全隔离 |
| 同账号两个 Loom、任意先后登录 | 自动登记到同一逻辑 Orch；无重复实例、无人工配对码 |
| 设备仅安装 Otter，未启动截图/Live | 经明确授权连接远程 Loom、登记并出现在该 Loom 和 Orch 的设备树中 |
| Otter 能力受限或无截图能力（含未来无头版） | 仅发布实际具备且获授权的能力；缺失或未授权能力明确拒绝，不因设备在线冒充可执行 |
| 停止 Live、退出 Otter、重启或切换 Loom | 媒体与设备登记不混淆；应用离线正确，重连不重复登记，旧目标不能继续控制 |
| 设备登记成功但未授权截图/输入 | 相应操作明确拒绝，不能借 Orch 委托绕过本机限制 |
| Windows 本机、远程 Web、Linux/server 登录 | 回调属于正确 daemon，凭据安全保存；分别给证据，不互相替代 |
| 票据重复消费、过期、错受众、错实例密钥 | 原子拒绝，不创建错误归属 |
| Loom 重启、连接替换、旧事件迟到 | 恢复稳定身份，旧连接/attempt 不污染当前执行 |
| Loom 换号和远程解绑 | 旧主体会话不可继续接收新任务，新主体不继承旧资源授权 |
| 既有跨账号 LAN peer 与独立 projection 身份 | 不被静默重绑，不借目录聚合泄露到当前 NAccount 云空间 |
| 一个端添加业务账号 | 其他端可用；不是仅看见账号名称，也不是只有 NAccount SSO 成功 |
| 源 Loom 下线与多端同时刷新 | 可迁移共享授权仍可用，刷新不会互相覆盖 |
| 共享授权撤销、用户停用、provider 失效 | 新调用拒绝或要求重新授权，已发凭据窗口可观测 |
| 定向任务目标掉线或权限撤回 | 不改投其他设备、不升级权限 |
| 超时、重复消息、取消丢包、重连 | 查询同一执行并对账，取消状态与真实停止分开 |
| direct node/委托/精细入口冲突 | 同一冲突资源不会被并发写入 |
| 自主目标含受控失败 | Loom 有界恢复或明确失败，结果有真实执行证据 |
| 敏感信息检查 | 公共任务 API、日志、事件、产物不含 token/cookie/根凭据 |
| 旧客户端混跑、升级失败、恢复 | 旧模式保持既有契约，新能力协商失败明确，数据与密钥可恢复 |

复用测试入口：

- Orch：`.sba/tests/identity.test.mjs`、`worker-smoke.mjs`、`account-devices.mjs`，engine 定向单测与 `session_takeover`、`cancellation` 集成套件。
- Loom：现有 NAccount、MCP share、设备授权、终端 relay 和 durable run 测试，加跨用户/上行连接场景；阶段收口执行 strict effective-line 门禁。
- NAccount：`server` 的 `type:check`、聚焦 Vitest、`test:check:cf` 与必要的 key-rotate 套件；主仓 `python -m unittest discover -s tests -v`。
- Otter：`device_pairing_http_tests`、`device_authorization_*tests`、`loom_local_connection_tests`、`application_loom_connection_tests` 及现有 Live/投射回归；按实际测试归属选用 `test-loom`/`test-save`/`test-live`，里程碑验真实 Otter UI 与设备通道。
- 在 Orchestrator 所属测试目录保存跨仓联调入口与稳定 fixture，显式传入各仓源码/二进制路径。临时结果放本机仓库临时目录或指定 `linshi`，不新建冷 Cargo target。

验证分为：协议/单测、隔离进程集成、真实登录与 provider 调用、真实跨网设备执行。每层分别报告，不拿 mock、health 或编译成功冒充后一层。
当前已运行的本地测试见第 10 节；本表中的跨用户自动配对、共享账号和真实跨机执行仍待后续验证。

## 8. 迁移、交付与发布

- 采用先扩展、再显式迁移、核验后才收缩的顺序。新增协议先能力协商；旧客户端遇不支持目标明确拒绝，不降级到任意命令。
- 保留 direct `orch-node`、Native 单 Hub、本地 Loom、不共享的本地账号；旧数据不根据邮箱或目录名自动归入 NAccount。
- 保留 Otter 原有独立截图、已有 Device 配对与 PNG/Live 功能；未启用云端管理时不要求 NAccount 登录，不自动启动屏幕采集或变更本地授权。
- 每个实例绑定/账号导入有稳定来源与幂等记录。重复导入、半成功、重新授权均可对账；不覆盖另一主体资产。
- 账号绑定变化不等于所有旧项目目录和设备自动转移。数据、授权和执行分别迁移，备份保留。
- NAccount 的业务源码是独立 Git checkout。未经授权不提交；只有定制提交得到授权并完成后，才能按 topic 执行 `export`、`verify` 并产出可复现补丁包。
- 不手改 `customizations/generated/` 或 `current.json`，不把 `melody-auth` 加入主仓索引，不向官方上游推送。
- 部署顺序建议：NAccount 兼容性增量 → Orch 支持新协议 → Loom 客户端启用 → 分阶段开放新能力。服务端能力不齐时明确不可用，不破坏本地模式。
- 回退优先停用新入口并保留新增数据；密钥、账号、任务和旧表不随代码回退删除。数据库恢复单独演练，不能将代码回退当作数据恢复。
- commit、push、客户端登记、真实账号授权、云资源变更和正式发布分别获取所需授权；本计划不构成这些操作的授权。

## 9. 进入开发时的默认决策与待确认项

默认按以下方案推进契约，不为无关选项阻塞 M0：

- 首版是当前可信 Orch 云服务中的按用户隔离空间；不把 Native Admin Token 后端伪装成多租户服务。
- 共享账号采用 NAccount 服务端加密托管与按需使用授权，而不是把全部根凭据同步到所有端；这不是零知识端到端加密承诺。
- 自动绑定包含清楚的首登授权说明；一旦同主体授权完成，不新增反复手工配对步骤。
- 第一轮先验证 Windows Loom 的完整自动接入，再补服务器安全存储和远程登录；未补齐前明确标注平台范围。

M2 开始前确定首个真实 provider、允许 scopes 和测试账号；云部署前确定正式客户端/回调、可信 Orch 地址、密钥保管与备份恢复方案。
若用户要求自托管多个 Orch、离线长期访问共享根凭据或零知识同步，应重新确认相应信任与恢复模型，不悄悄扩大首版范围。

## 10. 当前开发切片与验收边界

### 2026-12-29 方案 C：Windows 受管 Otter 计算

- **接入**：Loom 桌面和 CLI 可批量启用、检查升级、停用设备。Otter 托盘按 Loom、设备和本地目录单独授权，Herdr 权限独立。Loom 下载、验签并缓存，Otter 通过内网 Device HTTPS 接收、独立验签并托管 `orch-node`。Hub 凭据留在 Loom，任务、回执与产物均由 Loom 中继。
- **单机隔离实证**：一个 Loom 本机和两个原生 Otter Rust 接收端共享一次下载，在三个指定节点完成编译与分片回读。已验证同机去重、断传补发、重启免配对、故障回退、驻留期间延迟升级和离线撤销。重新授权后只轮换该设备的执行器身份，旧审批不能恢复执行。独立真实 Herdr Core 通过两轮终端与 PID 续接和释放退出检查。
- **验收限制**：见[复测命令](LOOM_COMPUTE.md)。测试用临时签名、合成设备登记与心跳、模拟桌面和模型。原生内测包启动检查不替代托盘交互、三台实体设备的网络隔离、真实账号与模型或正式发布验收。以下为既往阶段记录。

### 2026-11-30 架构收口：取消无 Otter 远程设备接入，统一必须通过 Otter 接入

- **拍板结论**：取消 Loom 侧“无 Otter 远程 MCP 设备接入”旁路，所有 Loom 下属受管设备统一要求安装并通过常驻 **Otter** 接入；保留**设备接入与截图/Live 媒体流解耦**，后续通过 Linux 版 Otter 与去除截图功能的无头服务器版 Otter 覆盖非 Windows 及无头场景；远程 MCP 回归 Loom MCP Hub。
- **Loom 本仓清理范围**：移除本地未提交工作树中的 `device_remote_mcp*` 后端/测试、Tauri 40 秒远程探测超时特判及前端 `RemoteMcp*` / `remoteDevices*` / `devices.remote.*` 代码与文案；保留 `/v1/devices/hierarchy` `schemaVersion: 3` 的严格登记 ID 枚举、真实 `otter_connected` 租约判断和 `terminalAgentSlotReady: null` 等有效基线。
- **Orchestrator 专项清理（2026-12-19 已完成）**：已移除 `crates/orch-protocol/src/loom.rs`（`RemoteMcp`、`server_id`、`capabilities_verified`）、`apps/orch-cf-worker/account/loom-registry.mjs`、`apps/web/src/resources.js`（及重建 `dist/index.html`）与 `.sba/tests/fixtures/loom-naccount-v1.json` 中的 `remote_mcp` 遗留字段，夹具同步替换为离线 Linux 无头 Otter 下属设备样本，并统一将未知连接类型的 `online` 强制收敛为 `null`。

### Loom 本地设备接入基础（2026-11-28 历史切片，其中无 Otter 远程 MCP 接入已于 2026-11-30 移除）

- 已实现：在现有设备目录绑定已配置的远程 MCP 服务，添加远程设备界面、端点确认、连接/工具目录测试、停用及单 ID 修改/删除。无需目标安装 Otter，复用既有 MCP 凭据存储和网络安全策略。
- 已实现：`/v1/devices/hierarchy` 升为 schema 3，按登记 ID 保留身份，不猜测物理主机合并；不虚构 Otter 会话、持续在线或执行就绪。设备管理按精确 ID 操作，旧投射/语言展示聚合未迁移。
- 安全边界：管理员专用；探测不调用工具；URL 变更需显式重新绑定；失败也清理远端会话；慢探测允许并发停用，过期结果拒绝；公开响应不携带远端认证材料。
- 不能据此声称完成：物理主机认证、能力执行授权、持续在线监测、Otter 新能力登记、NAccount 自动绑定/共享账号、Orch 资源同步及两种调度模式。
- 现有 relay 心跳没有完整的授权代际/资源占用证明，本批只修正目录的“未知执行就绪”语义，不宣称重构了 relay 执行安全生命周期。

本批验证结果（2026-11-28）：

- 通过：daemon 定向 HTTP/协议测试 **8/8**，包含两个真实隔离 daemon 互连、匿名/设备令牌拒绝、端点变化与重新绑定、会话清理、并发停用后拒绝迟到结果。命令为 `cargo nextest run --locked --offline -p loom-daemon --lib --test-threads 3 --no-fail-fast -E 'test(remote_device_mcp) | test(device_hierarchy) | test(m4_outbound_mcp) | test(request_concurrency_classification)'`；run ID：`8958b5b8-00ea-4386-bd3d-598ff9bc32a0`。
- 通过：detached Tauri 桌面传输预算测试 **3/3**，包含实际 4 秒延迟响应。命令为 `cargo nextest run --locked --offline --manifest-path apps/desktop/src-tauri/Cargo.toml --lib --test-threads 2 -E 'test(cloud_actions_have_bounded_network_budget) | test(remote_device_probe)'`；run ID：`57a52467-3aac-41f7-9199-505a29e7fbe4`。
- 通过：前端 `npm test` **386/386**、`npm run typecheck`、`npm run build`、`npm run build:web`，以及 `cargo build --locked --offline -p loom-daemon --bin loom-daemon`。构建仍有既有 `OtterCanvasDocument::read` / `daemon_auth_token` dead-code warnings。
- 通过：根 workspace 与 detached Tauri 格式检查、effective-line checker 自测 **15/15**、strict effective-lines **1632 个文件，超过 500 有效行的文件为 0**、本批差异空白检查及 UTF-8 无 BOM 检查。
- 通过：本轮两个隔离进程的 `/ui/` 均返回 HTTP 200 和 HTML，仅证明静态页面入口可服务，不代表页面交互通过。
- 受阻：浏览器工具返回 `The browser access host is unavailable`，没有打开页面或执行点击，页面布局、焦点、窄屏与原生桌面手测均未验收。
- 未验证：真实跨机/LAN TLS、真实 NAccount 登录、四端联调及全 Rust workspace 测试。隔离 daemon 互连不等于真实跨机，前端契约/构建不等于原生桌面人工验收。
- 清理：已按 PID、EXE 与唯一隔离目录核实并停止本轮两个测试进程，保留测试日志；未替换用户运行实例，也未提交、推送或部署。

下一切片：先固定 NAccount 可信实例绑定、登记票据与 Orch AccountHub 消费契约，再接 Loom 的登录上行与只读资源目录；不把目录发布者默认加入可执行节点候选。Otter 的通用设备/应用能力报告在 Loom 契约确定后接入，避免四仓各自创建竞争身份模型。

### Orchestrator M0/M1 契约与只读资源目录基线（2026-11-28）

- **已实现（本仓闭环）**：
  - 版本化契约 fixture `.sba/tests/fixtures/loom-naccount-v1.json` 固定 NAccount `loom.enrollment.v1`（`bind` / `grant` / `consume` Ed25519 签名载荷、S2S `loom.enroll.consume` 令牌响应、消费回执）与 Loom `schemaVersion: 3` → `loom.domain_catalog.v1` 只读目录映射；`loom-enrollment-fixture.mjs` 已按真实 NAccount 载荷签名验证。
  - `AccountHub`（`enrollment.mjs` / `loom-registry.mjs` / `workspace.mjs`）强化空白/控制字符 label、全零 Ed25519 公钥及 S2S `scope` 校验，新增 `orch_loom_catalog` 与鉴权只读端点 `GET /v1/looms/:loomId/resources`（登录/登记/上行/目录/可执行严格分离；按 `(issuer, sub)` 隔离）。
  - `orch-protocol` 新增 `TaskTargetKind`（`direct_node` / `loom_directed` / `loom_delegated`）与 `LoomDomainEntry` / `LoomResourceCatalog` / `LoomDevicesHierarchyV3` 规范化；`orch-engine` 对非 `direct_node` 目标原子拒绝且不混入 `nodes`；`orch-mcp` 在 AccountHub 启用只读 `looms_list` 与 `orch://topology/looms`（Native 保持关闭，不影响现有工具表）；`apps/web/src/resources.js` 与 `dist/index.html` 已重建并展示只读资源目录状态。
- **跨仓依赖与未实现边界（未在其他仓写入或伪造）**：
  - 依赖 Loom 实现安装密钥绑定、ticket 申请、调用 Orch `POST /v1/loom/enroll`，以及 Loom → Orch 认证上行会话与资源目录推送协议（Orch 故意未开放未认证的目录写入端点）。
  - 依赖 NAccount 补齐绑定撤销传播到 Orch（或 Orch 上行会话复核）及 M2 `ExternalConnection` 共享凭据 broker；依赖 Otter 在 Loom 契约落地后补充设备/应用能力报告。

### Orchestrator：本机认证目录发布与撤回（2026-11-28）

- **前提与边界**：原登记票据只授权 `register_only`。只有 Orch 和测试 issuer **同时为 loopback** 才启用本切片；生产路由不开放发布。合成发布者代表持有安装私钥的测试端，不代表真实 Loom 已验证物理设备或已筛除跨账号 LAN peer。
- **授权与发布**：工作区所有者经现有浏览器会话、guard 和 Origin 校验，对 fixture `domainCatalog.loopbackPublication.ownerPath` 发 `PUT {}`（准许本登记代际）或 `DELETE {}`（停用）。机器向 `machinePath` 发 `PUT`，JSON 仅含 `publicKey`、`signature`、`bindingVersion`、`enrollmentGeneration`、`catalog`。签名数组顺序、编码和限制见同一 fixture。受众是配置的 origin，工作区是登记结果，`loomId` 必须匹配公钥摘要；签名不是在线状态或执行授权。
- **快照**：只接受显式修订、发布时间与只读投影，不接收原始 hierarchy。恰含一个本机，主机 ID 不重复，每主机应用 ID 不重复。允许跳号的全量替换，不在新快照里的设备立即从读回消失。修订、时间不能倒退，快照不能早于本代登记。相同修订、时间和规范化内容（含数组顺序）重送成功；同修订异内容返回 `409`，不覆盖已提交快照。
- **恢复与失效**：发布响应丢失可有界重送原签名信封，不重领票据、不改 revision；收到冲突后停止盲重试，由 owner 读回当前修订后对账。`403` 不通过重试续权。当前代际从 `lastEnrolledAt` 起最多 5 分钟，重复授权不延时；到期后读取不再返回快照，即使密闭测试库内仍有旧行。主动停用原子移除快照并封住本代；新登记代际也清除旧快照和授权。浏览器已读出的数据不能远程收回。
- **本地验证**：`node .sba/tests/loom-catalog-smoke.mjs` 使用本机 workerd / SQLite DO、合成 A/B、临时配置和安装密钥，覆盖非空读回、未授权、错工作区、伪造内容、请求过大、响应丢失重送、同修订并发竞争、设备移除、撤回、换代及到期。`node --test .sba/tests/loom-contract-fixture.test.mjs .sba/tests/loom-enrollment.test.mjs .sba/tests/loom-enrollment-ui.test.mjs` 覆盖事务、授权有效期边界、旧登记契约及界面逻辑。未做原生人工点击，不以单 Hub Native 代替 Edge 多租户。
- **下一个真实依赖**：NAccount 当前 `routes/loomEnrollment.ts` 的绑定查询/撤销属于 Loom 用户客户端，Orch 的 S2S 路由只有 `enrollment/consume`，不是供 Orch 使用的撤销事件或状态复核 API。Loom 需实现按主体和共享授权筛选资源、安装密钥签名、持久 revision 与重连对账。未有这两端契约及验收前，不将此本机授权开关用于生产，不声称已完成解绑传播、自动上行、设备实时在线、M2 或执行授权。
- **本段回执**：定向 Node **15/15**、本机 Worker/SQLite smoke、Web 重建及 `--check` 均退出 `0`。真实 Worker 曾暴露空 PUT 请求体与超限流转发的差异；授权体固定为 `{}`，外层入口有界读取后再交 DO，最终 smoke 同时核验已知长度与分块超限均可读回 `413`。Rust/Native 未改，未将首段回执算作本轮新跑。

### 本机 Chrome / Native 验收及跨仓交接（2026-11-28）

`node .sba/tests/loom-account-chrome.mjs <本机 playwright-core 目录> <chrome.exe>`：使用现有 Worker 构建、临时 SQLite、独立浏览器配置，页面只允许访问本轮两个回环源。实测 headless Google Chrome `158.0.8127.88`：已有账号 UI 用例通过（A/B 收件箱、跨标签退出与清空草稿、320px 详情及重载）；资源页点击确认允许后，合成安装密钥发布的三项目录可展开，Otter 不进入执行节点，点击停用后页面移除主机，旧发布返回 `403`。退出 `0`。这是实际浏览器自动化，不是人工桌面验收。

Native/Rust：`cargo nextest run --locked --offline -p orch-daemon -p orch-protocol -p orch-mcp -p orch-engine --lib -E 'package(orch-daemon) | package(orch-mcp) | test(loom) | test(legacy_submit_task_request)'` **10/10**；`cargo nextest run --locked --offline -p orch-daemon --test e2e_three_nodes -E 'test(session_takeover) | test(workflow_http)'` **2/2**。均退出 `0`。后者使用本机 daemon HTTP/WS，验证连接替换与拒绝无效依赖后无半写入，不证明 Native 支持云多租户。

**P0 · NAccount → Orch 撤销复核（线上协议提议，双方均未接线；本地审计见本节末）**。现有用户端 `DELETE /api/loom/v1/bindings/:loomId` 会把 `bindingVersion` 加一、置 `revoked`、清掉待消费票据；没有通知 Orch。不要使用用户客户端权限冒充 S2S，也不要将 Orch 的目录 `DELETE` 当作解绑。建议先约定一个拉取接口，不同时引入 webhook：

- Orch 仅向配置的 issuer `POST /api/loom/v1/bindings/status`，JSON `{loomId,audience,nonce}`，nonce 为每次独立生成的 32 字节 base64url；使用独立 `client_credentials` scope `loom.binding.status`，不接受浏览器、Loom bearer 或 `loom.enroll.consume` 替代。此路径和 scope **尚不存在**。
- `200` 回执字段：`{protocol:"loom.binding.status.v1",issuer,audience,nonce,subject,loomId,bindingVersion,enrollmentGeneration,status,checkedAtMs,validUntilMs}`。NAccount 从权威存储取主体、绑定及代际，检查服务客户端与资源的受众关系；`status` 分 `active`、`revoked`、`denied`（用户停用、授权不再成立等，不等同于永久解绑）。不接收调用者指定的 owner。双方需先确认该 API 的披露范围和新鲜度窗口；合成验收可取 30 秒，**不是生产 SLA**。
- Orch 验证固定 issuer/受众、nonce、`loomId`、时间窗口，并从返回的 `(issuer,subject)` 重新派生 AccountHub；不匹配不写入。`active` 必须匹配正在复核的绑定版本与登记代际，仅证绑定有效，不能授予目录或执行权限。`revoked` 在同一事务记持久版本墓碑、清目录与授权；迟到 `active`、旧登记及重复撤销不能复活或倒退状态。`denied` 停止云访问但不伪造解绑；错主体、`401/403/404`、超时、无效回执和 `5xx` 均不能续权或创建墓碑，失去有效复核后不读写云目录。原有本地设备数据不删除。
- 合成联调退出条件：A/B 有相同显示名；A 在发布中解绑，Orch 收到新版本并拒绝迟到写入；反序与重复回执、断联超窗和进程重启后读回均不复活；B 不受影响。没有权威服务和 Orch 消费者前，以上均为待验。

**P1 · Loom → Orch 目录生产者（接收端仅 loopback 已证）**。Loom 在已授权用户上下文完成 `POST /api/loom/v1/bindings`（`register_only`）、`POST /api/loom/v1/bindings/:loomId/grants`，再向受信 Orch `POST /v1/loom/enroll` 发送且只发送 `{ticket,signature}`。从 grant 取 `bindingVersion/enrollmentGeneration`，从 Orch 回执取 `workspace/loomId` 并核对实例，不由用户输入工作区。登记结果未知须申请新票据，不能重放一次性消费。

- 先按当前主体及设备共享授权筛选，再由 schema 3 生成投影；未知归属的 LAN peer 不发送，不能靠接收端删字段证明资源归属。目录必须含一个 Loom 本机，`canExecute:false`；设备身份按稳定 ID，不按名称/IP 合并。未启用生产上行前，只有合成 owner 可通过上述本机预览流程授予目录权。
- `PUT /w/{workspace}/v1/looms/{loomId}/publish`，`Content-Type: application/json`，上限 262144 字节。签名原文为 UTF-8 `JSON.stringify(["loom.catalog.publish.v1",origin,workspace,loomId,bindingVersion,enrollmentGeneration,catalog])`；传输的 `catalog` 与签名时保持同一字段排列与数组顺序，不对 hash、漂亮打印文本或原 hierarchy 签名。公钥/签名为标准带填充 base64；字段及映射样本见 `.sba/tests/fixtures/loom-naccount-v1.json`。
- 按主体、受众、workspace、实例及登记代际隔离持久化待发信封和 revision，首次发送前落盘。发布 ACK 丢失、结果未知或 `409` 时停写并对账；本机可选机器接口见本节末，未启用时只有 owner 资源读口，序号相同本身不足以证明精确提交。`400/413/415` 修正输入，`403` 停止，`404` 核对登记。不得对未知结果自动补写、重领票据、盲加 revision 或换账号覆盖冲突。换代须重新授权并生成新快照，不重签旧数据冒充新采集。
- 合成联调退出条件：真实生产者代码在隔离 profile 过滤一条未授权设备、重启后重送丢 ACK 的原信封、对同版冲突停止、换号不发送旧主体目录。当前 Chrome 使用夹具发布者，不证明这四项。

### P0 本仓交付：仅离线撤销审计，不执行全局解绑（2026-11-28）

- **重新核对的接口**：NAccount `server/src/routes/loomEnrollment.ts` 第 22–26 行把绑定查询、创建、授权和解绑交给 `spa`；唯一 Loom S2S 路由是一次性 `enrollment/consume`。`services/loomEnrollment.ts` 的 `bind` 明确拒绝同一公钥恢复已撤销绑定。因此没有调用提议的 status 路由、没有复用 consume scope，也没有设置可开启生产复核的配置项。
- **可运行的最小边界**：`apps/orch-cf-worker/account/binding-audit.mjs` 没有 HTTP 实现或路由引用。默认 `check` 只返回 `unconfirmed/disabled`。测试显式注入两个回环源、固定的合成权威公钥、被核对工作区的 owner 摘要、该工作区存储和响应函数。每次复核使用独立 nonce；审计校验 Ed25519 签名、受众、主体摘要、实例、注册代际及新鲜度。签名用途 `orch.synthetic.binding-status.v1` **只是测试契约，不是 NAccount 已签发的凭据**。
- **读回的含义**：只有经核验、绑定版本高于当前登记且代际不旧的 `revoked` 才持久记录墓碑。独立 SQLite 表只保存 owner 摘要、安装 ID、撤销版本及核验时间；`active_observed` / `denied_observed` 都只属于当次观察，不缓存、不授予目录或执行权限。断联、超时、签名/存储失败一律不能给出肯定结果；同实例墓碑优先于乱序和重复回执。本地目录 `withdrawn` 和该墓碑互不代替。**审计器不修改登记、快照、权限或 UI，也不对现行目录路径实施权威撤销。**
- **本地验收**：`node --test .sba/tests/loom-binding-audit.test.mjs`。合成主体/密钥、进程内响应器及真实 SQLite 验证：显式撤销、断联及超时后迟到响应、错主体/错签名/nonce 重放、乱序 `active`、变更登记代际、存储失败、关闭并重开数据库后墓碑仍在。合法重新绑定以**新安装密钥、新 `loomId`、新一次性票据消费**登记；新目录仍是 `pending`，旧实例仍为 `revoked`。这不是同一密钥被重新激活，也不是生产联调。
- **启用前门槛**：NAccount 必须发布可核对的机器接口、独立 scope、受众与有效期，并确认传输或签名验证、密钥轮换、用户停用/同意撤回以及重新绑定语义。随后 Orch 才能将真实复核与登记、目录读写及撤销清理置于同一授权边界，验证失联超窗、重启和跨主体隔离。本切片不启动 P1。

### P1 本仓交付：丢 ACK 后精确查回最近一次提交（2026-11-28）

- 只在 Orch 和合成 issuer 均为回环、且显式设置 `ORCH_TEST_CATALOG_RECEIPTS=1` 时接受机器查询；外层 Worker 与 AccountHub 均检查。未改生产配置。入口、签名字段顺序及字节上限见 fixture `domainCatalog.loopbackPublication.receipt`。
- 安装端对**原发布签名字节**计算 SHA-256，取无填充 base64url 为 `submissionDigest`，不是对规范化目录再散列。`POST /w/{workspace}/v1/looms/{loomId}/receipt` 的 JSON 仅含 `bindingVersion,enrollmentGeneration,catalogRevision,submissionDigest,publicKey,signature`。安装私钥签署 `JSON.stringify(["loom.catalog.receipt.v1",origin,workspace,loomId,bindingVersion,enrollmentGeneration,catalogRevision,submissionDigest])` 的 UTF-8 字节；不能拿原发布签名当查询证明。
- 每个安装仅保存最近一次提交摘要，与全量快照同事务提交。已保存摘要的修订不可换载荷，连字段重排导致的签名输入变化也拒绝。老数据没有原提交摘要，不能靠读取或重复提交补造历史凭证。查询只做 SELECT：在当前工作区、安装、登记及授权代际、五分钟有效期、修订和摘要均匹配时返回原 `200 {recorded:true,catalogRevision}`，不返回目录或“当前最新版本”。撤回、过期、被替换、未登记及格式有效但证明不匹配的查询统一 `404`。它表示**无法确认**，不证明原提交失败；允许有界重试查询，不据此重放写入。无历史列表；不替代 P0 的权威解绑。
- 验收：`node .sba/tests/loom-catalog-smoke.mjs` 在实际回环 Worker/SQLite DO 中丢弃发布响应，**先只读查回，再独立测幂等重复**，覆盖同序冲突、跨工作区/错密钥、撤回与换代。`node --test .sba/tests/loom-contract-fixture.test.mjs .sba/tests/loom-enrollment.test.mjs` 包含磁盘 SQLite 注入回执写入失败、事务回滚、重开数据库并在 `PRAGMA query_only=ON` 下精确读回、授权到期边界。合成安装签名不是实际 Loom 客户端；真实生产者仍须实现待发信封持久化、查询与停止策略。

### 真实 Loom 目录采集与 SpringBok 原实例更新门槛（2026-11-29）

**本地证据，不是发布回执。** checkout 基线：SpringBok `ce5a46fb2917e42632580324a58dda161472f42e`，Orchestrator `7ffa1fc43f286dd507e04c6bc691cc8152e639b4`，Loom `d76c71fb7ba47ca5f53155550a26e864933282f3`，NAccount `13e7943505c59898ebb49495ea342fe9985902d1`。Orch 接收端包含未提交/未跟踪源码，Loom hierarchy 源也有 WIP。以上均非对原实例、线上执行器或本地 EXE 构建来源的证明。

`node .sba/tests/loom-catalog-smoke.mjs --real-loom-hierarchy` 退出 `0`。从相邻 Loom checkout 复制指定 SHA-256 `dd04e9fc87fc5e0179eeb0e34a4ac5705c22bd38f423f66e981c4c761c29de29` 的 `target/debug/loom-daemon.exe`（自报 `0.2.2`）；新建 profile、配置、运行库、合成 bearer 和主机名，用自有子进程的 manifest 核对 PID 和回环随机端口。`GET /v1/devices/hierarchy` 实际返回 schema 3、一个本机。Orch 投影移除地址；**由合成安装而非 Loom** 签名，实际回环 Worker/SQLite 接受、返回精确回执、读回相同主机；本地撤回后查回 `404`。这不验证多主体 LAN 筛选、真实登录、Loom 私钥或 NAccount 解绑。未连接已有 daemon。

**接口核对与最小实施顺序：**

1. NAccount `server/src/routes/loomEnrollment.ts` 有用户端绑定、grant、DELETE，以及 Orch S2S 一次性 `consume`。没有找到供机器复核撤销的路由。先实现并独立授权第 10 节 P0 权威契约；在 Orch 的目录读写边界实现新鲜度、失联关闭与墓碑，不把 OAuth token revoke 或目录撤回当解绑。Orch 登记还需要 `NACCOUNT_ORCH_CLIENT_ID` / `NACCOUNT_ORCH_CLIENT_SECRET`；当前 SBA 声明不交付这对 S2S 配置，不能拿 SPA client ID 或 master secret 顶替。由 owner 核定受众、专用客户端和秘密来源，不将秘密放进候选。
2. Loom `apps/daemon/src/naccount/{mod,transport}.rs` 的 OAuth issuer 固定、transport 禁回环 HTTP；`runtime/device_hierarchy_routes.rs` 按本机 registry 的 approved 记录枚举，并非按 NAccount 主体授权。当前未找到 Loom 对 bind/grant/enroll、目录签名发布或机器回执的调用。最小变更在 Loom：专用安装密钥、主体/共享授权过滤、按代际持久待发信封、精确回执查询；测试构建注入回环 issuer，不放宽正式网络策略。以两个合成主体、未授权 peer、丢 ACK 后重启、解绑后的拒绝完成隔离联验，再考虑开放生产接收。不得把 `ORCH_TEST_CATALOG_RECEIPTS` 用于生产。
3. SpringBok `ai-docs/lifecycle.md` 与本仓 `.sba/deployer.mjs` 须分别满足。根编排先取得原实例 `instanceId`、已认证父任务/结果摘要、已部署 SHA/版本、环境与资源身份，核对入口/域名、绑定、R2 与 DO 迁移基线。当前 manifest `0.2.0` 只是工作树版本；候选需固定可取得的另一 Git SHA 且版本更高。**无可发布候选**：dirty overlay 不是 `sourceSha`；即使取得 SHA，当前 adapter 仍在 provider 调用前拒绝 `preview` (`ORCH_PREVIEW_MIGRATION_UNSUPPORTED`) 和 `update` (`ORCH_UPDATE_RESTORE_UNSUPPORTED`)。
4. 解锁更新前，先有可恢复且与父实例绑定的 DO/SQLite、R2 数据及配置基线；独立 preview 资源上验证 `snapshot-copied`、`migration-verified`、`source-unchanged`、`side-effects-isolated`，实测恢复旧代码、绑定与数据的一致性。保留原实例与域名；`update` 须给出 `backup-created` 和 `data-preserved`。`verify` 固定所选部署的同 SHA/版本，只检查健康及匿名 MCP/收件箱门禁，不能代替 Loom 业务读回。失败或结果未知先停止写入、核对原任务回执，不自动重放；未证可恢复前不更新，不能降版本伪装新 `update`、仅回滚 Worker 而不管数据，或用首次 deploy/`complete-unpublished-hub` 替换原实例。实际 preview、update、verify、回滚均未执行。

本轮另跑 `node --test .sba/tests/sba.test.mjs .sba/tests/loom-binding-audit.test.mjs .sba/tests/loom-contract-fixture.test.mjs .sba/tests/loom-enrollment.test.mjs`：**20/20，退出 `0`**。含本地 SpringBok 真实合同校验器、模拟 provider 拒绝路径、合成签名及 SQLite；不是远端 SpringBok 任务。生产动作留给根编排。

**Loom 0.2.2 自动上行资格：阻塞，可不启动实例复核。** 运行 `node .sba/tests/loom-uplink-preflight.mjs`；本机退出 `2` 表示已复现上述固定 EXE 的已知缺口，`1` 表示证据变更或不可读，不能沿用旧结论。脚本对二进制和 daemon/crates Rust 工作树作协议字面量检查，以 hierarchy 和 OAuth token 路径作阳性对照；不读取账号存储，不运行 EXE。决定性限制是当前 `apps/daemon/src/naccount/mod.rs` 申请 `openid profile offline_access` 而非登记所需的 `loom.bind`，且固定 issuer，`transport.rs` 禁止 HTTP 回环；在所查源码和固定二进制中也未找到登记、发布及查回的 v1 协议标记。这是对已审版本和现有契约的判定，不是用字符串搜索证明任意实现绝无此能力。

下一版最低要求是**协议能力而非猜测版本号**：用户显式同意 `loom.bind` 后，由 daemon 自持安装密钥完成 bind → grant → enroll；测试构建可显式注入隔离 issuer 与 Orch origin，正式网络策略不放宽。目录授权独立取得后，首版只发本安装主机；daemon 先按主体/受众/workspace/安装/代际持久化原信封，再自行发 `PUT …/publish`。ACK 未知仅查 `POST …/receipt`，不补写、不自授权；换号、解绑、失权立即停发。新产物不能仅改探针哈希晋级：须在获准的隔离环境中、不向 daemon 注入外置 signer，由 Worker 实际读回该安装的精确摘要与序号，并验证进程重启后对账。上线另需 NAccount 权威复核及原实例可恢复演练。回退先停生产者、撤回对应代际的目录授权，隔离待发记录而不跨代重放；本地撤回不等于权威解绑。本次没有实例、权限或数据需要回滚。

### 已验证的兼容入口：用户显式触发本机 Loom MCP 发现

`orch-cli loom-discover http://127.0.0.1:<port>` 使用 Loom 官方 `POST /mcp`，而非目录导入 API。调用方须已持有该实例签发的 scoped share token，通过私有管道传入 stdin 并关闭管道；不要把令牌写进命令行或日志。命令不扫描实例、不读取账号/manifest、不代申请权限，不接受管理员 bearer，不使用代理或重定向。只执行 `initialize` → `notifications/initialized` → `tools/list`；输出 `discovery_only` 和该令牌可见的工具名。不调用工具，不写 Hub/SQLite，不证明账号归属、持续在线或目录已登记。当前 Loom 不提供仅允许 list 的专用 scope；**命令只发现，不意味着令牌本身没有其他权限**。不要为发现而扩大现有授权。

可复跑：`cargo build --locked --offline -p orch-cli` 后运行 `node .sba/tests/loom-mcp-discovery-smoke.mjs`。固定 0.2.2 EXE、随机回环端口、独立数据根中，Loom 为专用测试身份签发 120 秒 `screen:read` 令牌（`201`）；实际 CLI 握手 `200/202`，工具列表 `200`，仅见 `loom_live_frame_read`、`loom_live_sessions_list`，未读取屏幕。删除该合成令牌 `200`，同一令牌再次握手 `401`，CLI 退出 `1` 且无成功输出。该试验不依赖 synthetic signer。它是 CLI 本机功能；不需为使用它更新云 Worker，亦不解除 SpringBok `preview/update` 守门。停用命令并由签发端撤回专用 token 即可回退此连接，不涉及云数据迁移。

### SpringBok 同实例更新：本地恢复证据与放行条件

依据 SpringBok 已提交 `ce5a46fb2917e42632580324a58dda161472f42e` 的 `ai-docs/deployment.md`、`src/sba/preview.mjs`、`tests/cloud/upgrade-preview.test.mjs`：`rehearse` 从原实例和当前父任务派生独立 preview 实例，并非就地升级。源身份绑定 instance/task、previous SHA/version、环境、配置、资源及结果摘要；副本可写资源的 `(accountId,kind,remoteId)` 不得与源重叠。成功回执需完整资源与 URL、非空 snapshot 及四项检查：`snapshot-copied`、`migration-verified`、`source-unchanged`、`side-effects-isolated`。`destroy-preview` 只清副本，不还原原实例；正式 `update` 是绑定原实例与当前父回执的另一任务。平台的加密任务快照及两分钟确认不是应用数据备份；上述源码没有为 Orch 自动还原 DO/R2 的承诺。

| 应用面 | 可复跑的本机证明 | 仍缺、不得放行 |
|---|---|---|
| `ACCOUNT_HUB` / SQLite | `preview-rehearsal.test.mjs`：一个静止合成租户的旧登记表；真实 schema DDL 中断回滚；备份另建库、迁移读回、旧结构恢复 | 全量租户与对象 ID 清单、`HUB_COORDINATOR`、`BROWSER_GRANT` 的数据/事务/有效期，以及与 R2 共同的停写边界；不可把浏览器会话恢复成新的授权 |
| `SNAPSHOT_BUCKET` / R2 | `preview-r2-restore.test.mjs`：锁定版本的 Miniflare/workerd R2 binding，合成源、备份、中断目标和干净目标分别映射独立桶。分页（每页一键）枚举租户快照、staging、legacy 三键，包含空对象；验证键、长度、SHA-256 和所用元数据。关闭并重开运行时，从持久备份恢复；中断残留不续写，改动副本不改变源或备份；缺对象、改来源清单均拒绝 | 不是云 R2 版本/生命周期、并发写、多段上传或全量元数据恢复；未证明实际原桶拥有权、云端备份保留与旧版本读回 |
| 配置 / 副作用 | 清单绑定合成父回执和 `workerConfig` 生成的公开配置（Worker、账号、R2、DO 类与迁移标签、origin、公开 client ID）；替换为副本配置使独立摘要失配。**已实测不同 Worker/桶仍继承相同 `ORCH_APP_ORIGIN`** | 不得将当前包直接用作隔离预览；需独立的预览受众/回调、对外服务禁用或隔离、原 secrets 引用及绑定版本核对。名称/配置摘要不证明云 DO namespace 身份或密钥可恢复 |

**审批与回滚：** 原登录窗口未使用，真实实例、当前父回执、候选固定提交、资源清单及审批均未核实。保持 `ORCH_PREVIEW_MIGRATION_UNSUPPORTED`（未证隔离副本全量四项检查）、`ORCH_UPDATE_RESTORE_UNSUPPORTED`（未证同一恢复点的 `backup-created`、`data-preserved` 与原实例回滚）。未来应在授权副本上还原旧 Worker、配置/绑定与一致时点的数据并读回业务状态；有未知写入先停止、核对原任务，不以重复提交或删除 preview 作为回滚。**本轮可安全交付的最小候选仅是本地预检/演练，不涉及云 Worker 更新。**
### 浏览器 origin 隔离：已验证应用行为，未解除平台阻断

复跑：`node --test .sba/tests/preview-origin.test.mjs .sba/tests/identity.test.mjs .sba/tests/preview-r2-restore.test.mjs`。需要已有本地 Worker 构建产物、`.sba` 依赖和空闲的回环端口 4896/4897。测试不调用 deployer。两个非持久化 workerd 分别用 `ORCH_APP_ORIGIN=http://127.0.0.1:4896`（合成生产对照）和 `ORCH_APP_ORIGIN=http://localhost:4897`（预览），各设独立 `NACCOUNT_CLIENT_ID`、显式回环 `NACCOUNT_TEST_ISSUER`、临时密钥与 DO。两者使用不同 hostname，因为 host-only cookie 不按端口隔离。HTTP 测试客户端手动核对每个登录跳转再访问，不读取浏览器个人资料。

- **回调与授权：** 登录请求与 code exchange 都使用 `${ORCH_APP_ORIGIN}/auth/callback`；origin 不选择 issuer，也不替代客户端登记。省略测试 issuer 仍会使用正式 issuer，本机绝不能只覆盖 origin。实测两个合成 client 各自完成 PKCE 登录；把源 flow cookie 和 callback 强送到预览得到 `/?login=failed`，原 flow 在源端仍可兑换。双向复制 session cookie 和 guard 后，目标 `/auth/session` 均返回空会话，`/v1/tasks` 均为 `401`；目标自己的会话为 `200`。
- **可访问范围：** origin 不是全站网络 ACL 或 CORS 白名单。预览同一监听器换错 URL host，health 仍 `200`，session 显示 `configured:false`，即使提供正确 `Origin` 头，登录仍 `421`。根页面在此门之前。反过来，URL 正确但 `Origin` 头来自源站，发起登录、带有效预览会话写任务或退出均 `403`，原会话仍有效。此为真实 workerd 上的 HTTP 验证，不是浏览器 cookie 投递或真实 NAccount 联调。
- **平台仍缺：** `.sba/worker-package.mjs` 不按预览实例选择浏览器 origin；Worker 名、R2 名或 `workerOrigin` 不能证明回调已登记。开放预览前需独立 HTTPS 主机及精确回调登记、专用测试客户端/非生产授权环境（当前非回环配置固定正式 issuer，否则应禁用登录）、独立 secrets/DO/R2 绑定，并校验有效配置与出站隔离。不满足则不启动云预览；两道 `UNSUPPORTED` 守门不变。本项不证明原实例恢复、Loom 上线或已获审批。
- **生产源/预览草案静态预检：** `node .sba/tests/preview-draft-preflight.mjs` 无参数，只读本仓公开声明与打包配置，不查询实例或 vault。模型固定 SpringBok `ce5a46fb2917e42632580324a58dda161472f42e` 的 `cloud/service-preview.mjs:77–82`：`template=null` 的 `naccountClientId` 从源配置继承；`workerOrigin` 由实例模板重新生成；原 `applicationSecrets` 引用沿用。两份合成草案均经过本仓 `workerConfig` 和登录配置解析。当前结果 **exit 2**：目标域虽不同，浏览器 host 和实际回调仍相同，实际回调不等于预览拟登记回调，运行 client ID 和 `ORCH_MASTER_SECRET` 引用也相同。引用仅用匿名夹具标签判断同一性，独立引用不证明底层值不同。
- **复跑与边界：** `node --test .sba/tests/preview-draft-preflight.test.mjs .sba/tests/identity.test.mjs` 覆盖逐项拒绝及合成正例。诊断 exit 1 表示输入/契约待复核；exit 0 至多表示比较项满足，不是部署许可。最小接入条件是平台能为预览单独指定 client 和应用密钥引用，应用打包能选用独立浏览器 origin，并在授权环境核准精确回调登记。未接云预览、未验证真实 NAccount 登录或现有实例；原迁移与回滚阻断不变。
- **应用侧预览配置（离线，不进入 deployer）：** `.sba/preview-browser-vars.mjs` 的 `previewBrowserVars(sourceVars, draft, registration)` 只返回两项公开 Worker vars。`sourceVars` 来自可信源包的有效配置；`draft` 必须显式给出 `browserOrigin`（独立规范 HTTPS 主机，不从 `workerOrigin` 推导）与 `naccountClientId`；`registration` 必须由独立可信的预览登记提供 `{clientId, redirectUri}`，精确匹配 `${browserOrigin}/auth/callback`。缺项或不匹配时抛错，不回退到源身份。仅在隔离副本中合并返回的 vars，生产仍直接使用原 `workerConfig`。复跑 `node --test .sba/tests/preview-browser-vars.test.mjs`：用合成登记将两套配置送进真实登录处理函数，读取 `303 Location`，不跟随，也不兑换 code。
- **接线条件：** 这不是 SpringBok 当前支持的部署字段。未来需要可信的 preview 操作上下文分别传递源有效公开配置、预览专用 origin/client、经核准的客户端回调登记与独立应用密钥绑定；不能从同一份未核准草案自证登记。当前 HTTPS 登录仍使用固定 issuer，本方案不隔离发行方、不证明真实登记；在授权环境及其他恢复与资源隔离条件具备前，不接入云预览。

### P0 + P1 三仓真实进程闭环交付（2026-12-20）

- **NAccount（`melody-auth`）**：
  - 新增 SQLite 迁移 `0056_naccount_loom_binding_status.sql`，注册专用 S2S scope `loom.binding.status`（与一次性 `loom.enroll.consume` 及 SPA `loom.bind` 严格分离，拒绝用户令牌、`root` 或错 scope 调用）。
  - 新增 `POST /api/loom/v1/bindings/status`（`loom.binding.status.v1`）：仅接受精确三键 `{loomId, audience, nonce}`，不接受调用方自报 `subject`/`workspace`；核验当前已配置 `consumer` 应用授权、目标 `audience`、绑定代际（`enrollmentGeneration >= 1`）与不可变 `user.id -> authId`，返回 `active` / `denied`（账号停用、软删除、`securityVersion` 变更、Loom 应用停用或 `loom.bind` 同意撤回） / `revoked`（用户 `DELETE /api/loom/v1/bindings/:loomId` 后的权威撤销与递增 `bindingVersion`）及 30 秒有效窗口（`validUntilMs = checkedAtMs + 30000`）。
  - 默认严格要求 `https:` origin/issuer；仅在本地联调显式设置 `NACCOUNT_ALLOW_LOOPBACK_LOOM=1` 时放行 `127.0.0.1` / `localhost` 回环 HTTP，外部非 HTTPS 域名依旧 `503` 拒绝。
- **Orchestrator（`apps/orch-cf-worker/account/`）**：
  - 保留离线合成审计 `createBindingAudit` 原有接口不变；在 `enrollment.mjs` / `loom-registry.mjs` / `workspace.mjs` / `entry.mjs` 接入可选开关 `NACCOUNT_ORCH_BINDING_STATUS=1` 的实时 S2S 复核（`queryBindingStatus` 与工作区级 `reconcileWorkspaceBindings`）。
  - 校验回执 `protocol`、`issuer`、`audience`、单次 `nonce`、30 秒新鲜度窗口、公钥与 `loomId` SHA-256 派生一致性，以及 `(issuer, subject)` 派生的 `AccountHub` 工作区 ID；跨工作区查询统一映射为 `not_found`（返回 `404`），不泄露跨租户实例存在性。
  - `revoked` 原子写入 `orch_binding_tombstone`（保持既有 4 张 `orch_loom_*` 表计数契约不变）并清除 `orch_loom_{receipt,catalog_access,catalog,registry}`，使浏览器 `/v1/looms`、`/resources`、MCP `looms_list` 及后续迟到 `publish`/`receipt`/`enroll` 立即失效且重启不复活；`denied` 原子撤回目录访问并清空缓存快照，但不伪造永久密钥墓碑。
- **Loom（`apps/daemon/src/{naccount,orch_uplink}/`）**：
  - `naccount` 支持 `POST /v1/naccount/start` 显式可选 `{"loomBind": true}` 申请 `loom.bind` scope（空载荷保持原默认 scope 不变）；生产保持固定 `https://auth.aiaimimi.com` 与禁回环策略，仅在显式隔离回环环境变量 `LOOM_TEST_NACCOUNT_ISSUER` 合法时启用 `127.0.0.1` 回环 OIDC/JWKS/回调。
  - 新增 `orch_uplink` 模块（管理员专属 `/v1/orch-uplink/{status,shared-devices,enroll,publish,reconcile,disconnect}`）：按 `(issuer, principal)` 槽位在 `CredentialStore`（Windows DPAPI）自持 Ed25519 安装私钥，自动完成 `bind → grant → POST /v1/loom/enroll`；从 `hierarchy_devices` 投影 `loom.domain_catalog.v1` 时剥离 LAN IP 地址与本地工作流细节，默认仅导出本安装主机并剔除未列入当前主体 `sharedDeviceIds` 的局域网受管设备；发送 `PUT .../publish` 前先原子落盘签名信封与 `submissionDigest`，丢 ACK 或进程重启后先调 `POST .../receipt` 精确查回（`200` 直接确认且零重发 `PUT`；`404` 幂等重发原字节；`403/409` 立即停写进入 `halted`）。
- **三仓实证与未变边界**：
  - `node .sba/tests/loom-three-repo-smoke.mjs` 在隔离目录同时拉起真实 `NAccount`（Hono + SQLite `0001..0056` + RS256 JWKS）、真实 `Orchestrator` `workerd`（Release WASM `AccountHub` + `NACCOUNT_ORCH_BINDING_STATUS=1` + `ORCH_TEST_CATALOG_RECEIPTS=1`）与两个真实 `loom-daemon.exe` 子进程（`owner-a` / `owner-b`），实测 PKCE 登录、自持密钥自动登记、未共享 LAN peer 过滤、截断 `PUT .../publish` 响应后杀进程重启经 `/receipt` 零重发恢复、浏览器与 MCP `looms_list` 读回、跨租户 `404` 隔离，以及 `NAccount` `DELETE /api/loom/v1/bindings/:loomId` 后 MCP/浏览器实时清空与迟到 `publish` `403` 停写。
  - 以上为本机回环多进程集成实证，不代表已执行云端部署、生产客户端登记、Otter 跨机执行（M3/M4）或 M2 第三方业务账号金库联调；`SpringBok` 的 `preview/update` 守门保持不变。
