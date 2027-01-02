# 原机按需编译：Worker + AccountHub

这个入口不依赖常驻桌面、浏览器、提示词投递、厂商登录态或额外 Linux 调度服务器。调度由现有 Worker 下每个工作区的 `AccountHub` 承担。编译仍在原 Linux 设备执行，不在 Worker 中执行。没有原机驻留进程时拒绝提交；不会改走桌面兼容路径、开新机器或调用厂商恢复服务。

## 部署前提

1. 通过既有 SpringBok 同实例 `update` 流程发布已审定的固定提交并 `verify`，保留原 DO 绑定、主密钥、桶、应用域名和工作区。无需新 namespace、Cron、入站端口或 Worker 长期计算凭据。先排空旧调度器和未确认请求，保留旧调度器历史记录。同一原机只接入一个调度器；新表不会导入旧的本机占位，不要在有歧义的旧基线上切换。
2. 仅在厂商允许长期运行、能提供跨会话监督和持久化存储的**原机**启用。要求 Linux x86_64、Python 3.11+、rustc、已授权的 HTTPS/WSS 出站、校时、配对时的账户及 HOME、`~/.orch` 和设备目录 0700、`node.json` 0600、已校验的缓存节点。不要复制设备令牌、导出 Cookie、保活厂商会话或修改厂商系统服务。若环境被暂停，必须另有厂商认可的恢复方式。
3. 把同一受审版本的 `apps/orch-node/{cloud-edge,cloud-relay,cloud-resident,cloud-launch}.py` 放在任务不可写的目录。确认原机缓存 `orch-node-<binary>` 的 SHA-256 和实际 `cloud-launch.py` 的 SHA-256。通过厂商允许的监督器运行以下前台命令（参数不是密钥），到期必须停止；不要把过期时间改成每次重启自动滚动。

```sh
python3 -I -B /opt/orch/apps/orch-node/cloud-edge.py "$https_origin" "$workspace" "$node_id" "$launcher_sha256" "$binary_sha256" "$lease_until_ms"
```

驻留授权最长 30 天。空闲时每 15 秒主动拉取一次，短时断网退避到 30 秒，45 秒未见或剩余不足 270 秒即不再接新单。三台全天空闲约 17,280 次拉取/日，另计 Worker 请求、DO 调用和 SQLite 读写；实际费用取决于账号配额。停止监督器并核对正在运行的任务后，等最后一次拉取失效。设备凭据被轮换会立即阻止旧凭据继续拉取。原机不接受外部地址、命令或脚本，不下载或重新配对。

## 一次提交，稍后取回

使用已授权的标准 `compute` 身份。这里的 CLI 是短期调用方，也可从云端业务服务调用 `edge-demand.cjs` 导出的 `submit(transport,node_id,dir,approval?)` / `status(transport,node_id,task,out?)`。不需要运行 `orch scheduler`。首版只支持 `main.rs` 入口、最多 64 个源文件、合计 256 KiB、固定 `rustc -O`，不包括 Cargo、通用 shell 或大工程。以下参数替换为实际路径和编号。

```sh
cli=apps/orch-cli/compute/edge-demand.cjs
node "$cli" plan "$node_id" apps/orch-cli/compute/probe
node "$cli" submit "$node_id" apps/orch-cli/compute/probe "$approval"
node "$cli" status "$node_id" "$task"
node "$cli" status "$node_id" "$task" "$new_output_file"
```

- 预览只读，核对工作区、设备、驻留身份、心跳、源码摘要、价格（`null` 表示未知，不是零）、编译参数和截止时间。`submit` 明确批准本单，先通过现有幂等接口创建待审批任务，再登记回传和云调度。只有收到 `waiting` 等调度回执才算交接成功。审批指纹最多 4 分钟，不能越过当前计算访问授权。**提交端退出不撤销已批准的任务**。全程无需保留用户令牌在调度器，查询和取回仍需要有效授权。
- 只在调用者可审批的原任务上接受调度；原机以已有设备凭据主动领取唯一 nonce。相同离线心跳只允许投递一次，设备本地另有 `resident-<heartbeat>.claim`。回执丢失不再发；若只创建了待审批任务、返回不确定或出现 `blocked`，按原任务和提交 key 核对，必要时取消原任务并在原机建立新基线，禁止换 key 重发。
- DO SQLite 持久化进度，与原 Hub 维修、回收、Loom 共用最早 alarm。只在同一启动器匹配、新的两次心跳递增、工程投递已回执后调用原生审批；审批不明只核原任务。验证指定节点、成功退出、唯一启动事件、全部分块和 SHA-256，再按原排空规则释放此次启动器。原节点离线且代理回报对应 nonce 退出才记 `succeeded`。受监督启动器上限 210 秒，不适合长构建。产物仍受 16 MiB 和原有登记起 30 分钟限制；状态终结后保留 30 分钟。审批、退出、取回分别核验，不以可见心跳代替成功。

## 验证

`node .sba/tests/cloud-launch-smoke.mjs --edge-demand` 使用隔离账号、本地 workerd、真实 Linux Docker 节点和 TLS 代理。可追加 `codex_cloud`、`antigravity_remote` 或 `muse_vm` 单测一种配置。Codex 配置在交接后重启 workerd 并重新打开持久化 DO；Muse 配置同机连跑两轮。单测 `node --test .sba/tests/cloud-control.test.mjs` 覆盖撤销、抢占、错误 ACK、丢回执、重复请求、错误产物与更早 alarm。不能用这些结果代替生产原机验收。

生产验收还需：确认运行版本和原机驻留状态，关闭本地调度与浏览器依赖，从云端提交，等待跨会话恢复，核验原机标识、两次新心跳、单次启动记录、退出与离线复取，多轮验证，并覆盖厂商允许的休眠/恢复周期。2027-01-02 11:32（北京时间）原生产 Hub 的三台设备均为 `offline`、`resumable:false`，未返回 `resident` 字段；本次预检没有提交生产任务。
