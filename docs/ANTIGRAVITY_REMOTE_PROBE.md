# Antigravity Remote：一次性编译探针

## 接入边界

E064-A1 的厂商定时会话在新环境启动，HOME 为 0750 且没有 `.orch`。不要复制原设备目录、放宽权限或发放通用节点令牌。该通路只能编译固定 Rust 探针，不执行产物，不创建节点、签发计算令牌或调用原机任务审批。默认关闭。它是临时环境验证通路，不是 `resident` 或 `scheduled`，也不是原工作区恢复证明。

按 [Remote Agents 的 Network secrets 说明](https://antigravity.google/docs/remote-agents)，使用**仅限该项目**、仅限 `orch.yamiyu.com` 的自定义请求头 `X-Orch-Remote`。由厂商代理注入，切勿用全局凭据、环境变量、URL 参数或计划正文传递。项目内能访问此主机的代码均可能发出带该头的请求；凭据只证明项目出口可用，不是 VM 远程证明。应使用隔离项目、可信任务和受控出口，禁用日志采集该头和请求体。

## 上线与验收（需要单独批准）

1. 通过 SpringBok 受管流程更新原 Worker 并复核版本。入口为 `https://orch.yamiyu.com/orch-probe-<sha256>`，对应 `apps/orch-node/remote-probe.py` 的固定发布字节。E066（0.5.11）为 5444 B，SHA-256 `7168b41d913ec380c1bea21781f367c5ee4969ffa85cdaea84b8eed8f3ee282b`。下载及回传统一使用 `User-Agent: Orchestrator-Remote-Probe/1.0`；默认 Python 客户端实测返回 `403`。拒绝重定向，限长并按预先核准的摘要校验后直接从同一份字节运行，不落到项目目录。使用 Linux x86_64、系统 Python 3.11+ `-I -B`。先执行 `--check <原生 rustc 绝对路径>`，只核元数据和摘要，不运行编译器或联网。拒绝 rustup 链接、组或其他人可写的父目录。候选摘要须与可信发行来源另行核对，不能用探测结果自行授权。
2. 用安全渠道生成独立随机 32 字节、无填充 base64url 编码的秘密；只有项目代理存储该值。`proxyDigest` 为秘密文本 UTF-8 的 SHA-256 无填充 base64url。若项目使用占位模式，厂商只向临时环境提供假值 `ORCH_REMOTE_PLACEHOLDER`，客户端仅在指定域名探针请求头使用它，不交给编译器。切勿把真实秘密填入环境变量。工作区仅按已批准的任务校验摘要；未批准时无领取权限。若部署方预置 `ORCH_AG_PROBE_BINDING=<64位工作区ID>:<小写项目UUID>:<proxyDigest>`，该限制优先，禁止任务自行提供摘要或越过错误配置。原实例更新不更改部署字段。
3. 已认证工作区所有者通过已有同源及会话保护的 `POST /v1/remote-probe` 显式批准 `{action:'arm',id,project,slot,compiler,proxyDigest,approved:true}`（有部署限制时省略 `proxyDigest`）。`id` 为本次独立的 32 位小写十六进制随机编号，`compiler` 为固定 64 位小写 SHA-256，`slot` 为未来 24 小时内的 UTC 毫秒。单工作区最多 8 条未清理记录，按递增时点至少相隔 15 分钟。仅授权此固定探针，不能指定源文件、命令、节点、目标地址或额外参数。DO 不会因此自动创建厂商计划。
4. 厂商计划只需提供经审核的入口和六个非秘密参数：`WORKSPACE PROJECT ID SLOT_MS RUSTC_PATH RUSTC_SHA256`。临时机主动 POST 到 `/w/<workspace>/v1/remote-probe`；只在 `[slot, slot+13min)` 领取一次，响应绑定随机 `ag-temp-…` 和内存中一次性回传票据，服务端仅留票据摘要。原子占位先于回复，丢回执也不补跑。独立 0700 目录、干净编译环境，固定 `rustc main.rs -C strip=symbols -o probe`，60 秒超时。输出限 768 KiB，含本次随机标记，回传时检查 ELF x86_64、长度及 SHA-256，`slot+15min` 后拒绝。只允许一次成功落库。厂商若只有循环计划，首触发后必须暂停并核对，防重放不等于免除后续厂商调用费用。
5. 所有者仅用 `{action,id,project}` 分别 `status`、`stop` 或 `read`。停止阻断领取与回传，不承诺中止已在厂商运行的编译器。产物仅在原绑定下可读，到时点后 24 小时失效，由共享 alarm 清理。读取后独立核对摘要和本次标记，**不运行文件**。匹配标记不能证明执行不可伪造，必须另核厂商自动回合、编译退出与时间。若还需要接入真实业务源码，须另行设计审批、沙箱和隔离回传，不复用此探针权限。

## 本地验证

- `node --test .sba/tests/remote-probe.test.mjs`：授权、过期、并发、暂停、错绑、篡改和复取。单测的模拟字节不算编译证据。
- `node .sba/tests/remote-probe-smoke.mjs`：合成账号、真实本地 workerd 和 SQLite，领取后重启再重放被拒绝。禁网 Docker Linux 运行真实 Python 和原生 rustc，测试用标准输入输出替代厂商代理和外部 HTTPS；容器退出后由所有者复取，字节及标记一致，节点清单仍为空。E065 最后一次 350368 B，SHA-256 `10e8f84274d69c3c3f7238e72e054e31f04ed2bad000fd6e9f0c2c84448f35b1`。随机标记使每次摘要不同。
- 本地通过不能证明厂商代理注入、跨环境入口投放、外部 TLS 或真实厂商定时编译。此前 E064-A1 周计划保持暂停，不复用。
