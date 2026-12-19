# 云端个人工作区

Orchestrator 的 Cloudflare 入口使用 NAccount 登录。打开控制台 → 登录 → 进入自己的任务收件箱，直接处理审批或失败。资源页显示**当前账号专属**的设备接入命令和 MCP 地址。Native 的 `local/api/web` 仍是独立的单 Hub 管理令牌模式，不要把它当作多用户云后端。

## 正式开通

1. 在 NAccount 管理端查找或登记 **Orchestrator 自己的、已启用的 SPA 客户端**。Issuer 为 `https://auth.aiaimimi.com`（用户门户为 `https://account.aiaimimi.com/`）；精确回调为 `https://orch.yamiyu.com/auth/callback`，没有尾斜杠。浏览器登录只申请 `openid profile`，不使用门户、Loom 或 S2S 的 client，也不配置 SPA client secret。下述 Loom 登记使用另一个独立 S2S 客户端。
2. SpringBok 公开配置 `naccountClientId` 对应 Worker var `NACCOUNT_CLIENT_ID`。`ORCH_APP_ORIGIN` 在本项目固定为 `https://orch.yamiyu.com`；该域名必须经部署平台绑定到**同一个 Worker**。Worker 的 `workers.dev` 探针成功不证明自定义域名或真实账号登录成功。缺 client、主密钥或访问域名不符时不放行，不回退到管理员令牌。
3. 保留原 R2 桶、v1 DO 类和迁移历史；v2 只新增 `AccountHub`、`BrowserGrant`。保管并备份 `ORCH_MASTER_SECRET`；直接更换它会使旧工作区的托管凭据和委派令牌无法解密或验证。生产日志不得记录 `/auth/callback` 查询、Cookie、认证头、快照签名或兑换响应；检查 Worker 以外的代理、追踪和日志规则。
4. 上线须通过支持现有实例备份、恢复与回滚的升级流程；当前 SBA `update` 仍会拒绝操作。不要强行首发、套用旧首发修复回执、从控制台直接覆盖或接管旧租户。旧资源默认无人认领；需要迁移时，另行核验归属、停写/备份、恢复演练，再按账号导入。回退到旧架构前须评估该版本会重新暴露旧 Hub 路由及桶访问，不把代码回退视作数据恢复。
5. 在正式域名用两个独立真实账号核对：首次和再次登录的工作区、相同项目名、任务详情/审批、设备与 MCP、退出后旧标签页失效。不要用邮件地址推断两个账号相同，或用探针、模拟身份代替正式验收。

## 服务端边界

- `POST /auth/login` 创建 10 分钟一次性交易，重定向到发行方 `/login`。回调校验 `state`、客户端、精确 URI 和 S256 verifier，通过固定 issuer 的 token/userinfo 接口确认 `sub`；不解析或信任未验签 ID Token，不保存 NAccount 的 access/refresh token。
- 服务端以 `(issuer, sub)` 派生稳定账号空间。每个空间有独立的 DO / SQLite、节点会话和派生的加密/签名密钥；昵称只是显示信息。绑定 R2 和使用托管凭据签出的外部 R2 URL 都使用物理工作区前缀；暂存键仍归入 `orch-staging/` 生命周期规则。外部桶凭据自身已有的上游权限不由 Orchestrator 撤销。
- 新建 `AccountHub` 在初始化业务表之前保存独立域 HMAC，冷启动时先验证当前 DO ID 和主密钥。错配不提供任务、Loom、快照或租约服务。**这不是数据库内容签名，也不能证明 DO 与 R2 来自同一恢复点。** 保全清单须另行绑定身份、配置、密钥版本、数据库及对象清单与摘要。
- **兼容性变化：未绑定的非空旧库默认拒绝服务（503），即使提供历史密钥也不自动认领。** 登录成功不代表工作区已经开通。正常模式只在没有应用 schema 的空白空间建立新绑定；恢复环境必须在首次访问前显式设置 Worker var `ORCH_RESTORE_POLICY=bound-only`，额外禁止空白替代库及缺少失败复核、MCP 客户端、节点会话或目录表的副本。已登记 Loom 但丢失授权或回执表时也拒绝打开，防止把撤回当成未决定。
- **外部 MCP 旧令牌统一失效**。已绑定工作区常规升级时可创建空清单，不从旧令牌反推授权；登录与节点配对不受这次换代影响。登录「资源与接入 → 外部 AI」逐个签发，核对名称、编号、权限和到期时间。删除指定编号后，其他同名客户端仍有效。`/w/<工作区地址>` 下不提供令牌管理接口。
- 严格恢复要求 `task_submissions`、`workflow_submissions` 和工作流校验视图存在。优先使用 `orch_incomplete_workflows_v2`，兼容仅有 v1 的旧恢复点。v2 支持所有者 32 位编号和 MCP 64 位内部键；首次升级时新增而不覆盖 v1。核对 `task_s` 单任务双向登记、键和摘要格式，`task_w` 步骤映射、任务归属及反向边，缺步骤或边拒绝恢复。常规升级只允许在没有相应编号任务的已绑定库中初始化空登记。恢复点之后的创建编号不可据此判断未执行，禁止按丢失的编号批量重放。
- **恢复不是撤销同步**。冻结后才撤销的 v2 授权在恢复旧副本时可能重新有效。恢复区先隔离外部入口、节点及真实供应商，按冻结点外独立保存的最新授权与撤销记录核对；无法确认就逐项撤销，确认清单为空后重新授权。未经核对禁止开流。旧 Hub 还可能接受未过期的 v1，禁止直接切回。
- 旧库须单独停写和保全，核对原实例、主体映射、DO ID、密钥版本、托管凭据和对应对象；在隔离副本上另行评审迁移和回滚。不要手工创建证明表、替换主密钥、清表重试或退回会读取未绑定明文的旧版。本轮不提供迁移写入工具。
- 浏览器只持有不可读的 `HttpOnly; Secure; SameSite=Lax` 会话 Cookie（显式回环测试除外）。每次业务请求检查服务器会话及标签页的会话标记，写请求还检查同源 `Origin`。登录有效期不超过上游 access token 的有效期且最长一小时；停用上游账号不是即时撤销既有业务会话。退出立即撤销本应用会话，不退出 NAccount 全站 SSO，不停任务、不撤设备或已颁发的 MCP 授权。
- 外部设备、MCP 客户端使用控制台给出的 `/w/<工作区地址>`。地址不等于授权：配对码一次性、WS 首帧仍须节点凭据、MCP 检查权限和到期、快照票据检查方法/对象/到期。云端拒绝旧的全局 Admin Token、`X-Orch-Hub-Id` 及未限定工作区的 `/mcp`。旧 CLI 的管理员 REST 命令仅用于 Native，不能拿云服务秘密替代账号登录。

## Loom 身份登记：仅登记，不授予执行能力

- 精确机端入口为 `POST /v1/loom/enroll`，不依赖浏览器 Cookie；仅接受 `application/json` 的 `{ticket,signature}`，整个 body 最大 4 KiB，拒绝额外字段、查询参数、客户端 owner/workspace 选择头。票据是 32 字节的 43 字符 base64url；签名是 64 字节的标准 padded base64。签名校验和票据一次性消费由 NAccount 负责，不能用浏览器会话或任意外部 bearer 替代。
- 在 Worker 的部署 secret 中另配 `NACCOUNT_ORCH_CLIENT_ID`、`NACCOUNT_ORCH_CLIENT_SECRET`。这是专用、启用的 S2S client，只授予 `loom.enroll.consume`；不要复用 SPA client、root scope、Loom 客户端或全局管理员令牌。当前 `.sba/` 契约暂未注入这两个 S2S secret，缺配置时 `POST /v1/loom/enroll` 返回 503，**不影响已有浏览器登录契约**。这两个 secret 不写入公开 SBA 配置、浏览器产物或日志。
- 每次登记只向受限 issuer 的 `/oauth2/v1/token` 以 Basic 认证申请 `client_credentials` / `loom.enroll.consume`，再用短期 bearer 调 `/api/loom/v1/enrollment/consume`，总计最多两次上游请求、共用 10 秒期限、不跟随重定向、不重试、不持久化 token。消费请求的 audience 始终由服务端取精确 `ORCH_APP_ORIGIN`，不接受客户端选择 issuer 或 audience。登录与登记仅接受 HTTP 200、UTF-8 JSON；token / userinfo 各限 32 KiB，consume 限 16 KiB，内部登记写入须有 256 字节内的精确 `{"registered":true}` 回执。登录会话有效期从开始兑换计算，不因慢响应延长。
- 只接受 `loom.enrollment.v1` 的精确字段：`protocol,issuer,subject,audience,loomId,publicKey,bindingVersion,enrollmentGeneration,label,verifiedAt,expiresAt`。校验 issuer/audience、非空 subject、32 字节标准 base64 Ed25519 公钥与 `loom-<SHA256(pubkey)>`、正整数版本代际和毫秒时间；过期结果拒绝。使用与浏览器相同的 `(issuer,subject)` 派生 AccountHub，无需保存 subject。
- AccountHub 的独立 SQLite 表 `orch_loom_registry` 仅保存登记元数据，不写 Rust `nodes`、不触碰 alarms、不签发 node token、不授管理员权限。同账号同 Loom 恢复原 ID；相同代际不覆盖，旧代际返回 409；写入使用同步事务。`/internal/loom/enroll` 仅由机端入口从零构造内部请求，浏览器和 `/w/…` 不可调用。
- 成功响应仅为 `{loomId,workspace,state:"registered",online:null,canExecute:false}`。浏览器 `GET /v1/looms` 仍须已有 session 与 guard，只返回当前账号 `{looms:[{loomId,label,bindingVersion,enrollmentGeneration,lastEnrolledAt,state:"registered",online:null,canExecute:false}]}`；不返回公钥、主体、票据、签名或任何 token。「我的 Loom」是独立只读列表，Native 不调用该 API，也不把记录加入任务设备候选。它是登记快照，不是实时 NAccount 撤销状态、在线探测或执行授权。
- **只读资源目录与契约边界**：浏览器 `GET /v1/looms/:loomId/resources` 与工作区 `/w/<workspace>/mcp`（需 `nodes_read` 权限，提供 `looms_list` 与 `orch://topology/looms`）仅暴露当前已验证账号的只读目录快照（`loom.domain_catalog.v1`，可从 Loom `schemaVersion: 3` 的 `host_to_apps` 规范化），未同步目录时明确返回 `catalogState:"unavailable"`，所有节点/应用/远程通道均固定 `canExecute:false` 且不写入 `nodes`。`orch-engine` 对非 `direct_node` 目标（`loom_directed` / `loom_delegated`）在入口原子拒绝，不静默降级为旧节点任务。版本化跨仓契约测试夹具位于 `.sba/tests/fixtures/loom-naccount-v1.json`。
- 目录发布和授权入口仍仅限双回环预演。登记摘要不等于快照授权。浏览器和 MCP 读取均要求显式启用、本代登记时间不在未来且未满五分钟、发布时间落在本代登记到当前时间内。到期或撤回后不再返回主机、修订号或发布时间，不能远程收回已经读出的数据。
- **一次性消费后的恢复**：如果 NAccount 已消费而 AccountHub 落库失败、响应丢失或超时，Orchestrator 不伪造成功、不自动重放旧票据。Loom 必须申请新票据再登记；如果原写入已成功，新代际会恢复同一个 Loom ID。只有明确成功响应才可标记本次登记完成。日志与追踪不得保存票据、签名、Basic/Bearer 头、上游 token 或消费响应。

## 不动真实账号的本地体验

构建控制台、Worker 并安装 `.sba` 锁定依赖后：

```powershell
node .sba/tests/worker-smoke.mjs             # 独立回环 4896；完成后自动关闭
node --test .sba/tests/loom-enrollment.test.mjs .sba/tests/loom-contract-fixture.test.mjs
node .sba/tests/loom-enrollment-smoke.mjs   # 复用已构建 Worker，独立回环 4898
node .sba/tests/loom-catalog-smoke.mjs      # 同一端口，串行运行；含已保存目录的自然到期
node .sba/tests/local-account-preview.mjs 4894
```

看到 `READY` 后打开 `http://127.0.0.1:4894/`。选择演示账号 A 或 B，各有一条待审批示例，没有连接执行节点；通过「设置 → 退出当前工作区」换账号。这个测试发行方不接收真实密码，只监听回环，不进入生产 bundle。每次启动新建临时测试状态，临时配置/产物位于本仓 `target/account-fixtures/orch-account-preview-*`，关闭时只清理已核实的本次目录。Loom smoke 使用合成 issuer 的 Ed25519 票据证明 Worker/SQLite 隔离与拒绝路径，不能代替真实 NAccount 的签名契约、绑定/撤销、一次性消费或真实 Loom 验收。生产验收仍需专属 SPA/S2S client、正式域名和实际账号。
