# 云端业务触发原机编译

本页接口要求 Hub `0.5.9`。`0.5.8` 只有 [驻留代理与分步调度](CLOUD_EDGE_DEMAND.md)，不能调用单次提交和原机定时接单接口。旧代理不会自动转为定时代理。

## 选择原机通路

| 通路 | 先决条件 | 没有任务时 | 不能证明的事情 |
| --- | --- | --- | --- |
| C：`resident` | 厂商允许的原机监督服务，当前代理租约和最近 45 秒拉取有效 | 原机每 15 秒拉取 | 单次长命令不证明厂商允许永久服务 |
| D：`scheduled` | 厂商正式调度能力能反复回到同一已配对设备；首次单次拉取已登记 | 拉取一次并退出，不留后台进程 | 登记只证明曾经接通，不能证明下次厂商任务一定执行 |

两种通路都不使用本地浏览器、消息扩展、桌面调度器或登录 Cookie。D 是**原机上的厂商定时执行与 Hub 等单协议**，不是由 Hub 启动 VM；本仓库不会替厂商创建计划或在新 VM 初始化旧身份。没有可确认的原机定时执行或经过授权的官方接口时应阻塞，不转投其他设备。计算授权不包含 `wake` 权限。

先按原有方式安装同一版本的 `cloud-edge.py`、`cloud-relay.py`、`cloud-resident.py` 和与原设备匹配的 `cloud-launch.py`，核对已配对的节点二进制、设备目录和 `HOME`。C 沿用原监督流程。D 仅由获准的厂商前台任务调用：

```python
import os, subprocess, sys

# 直接父进程在前台等待。lease_until_ms 是审批时固定的绝对截止时间，不能逐次顺延。
sys.exit(subprocess.run([
    sys.executable, '-I', '-B', edge_path, origin, workspace, node_id,
    launcher_sha256, binary_sha256, str(lease_until_ms),
    '--supervisor-pid', str(os.getpid()), '--one-poll',
]).returncode)
```

首次空拉取登记 `scheduled`，不宣告 `resident` 在线。空拉取退出 0 不等于完成编译。后续只在有任务时接一单、回报退出后结束。任务需要可用的前台时间（至少 270 秒），租约最长 30 天。时间不够、设备变化或监督中断时停止，不用保活手段或系统级后台任务延长厂商会话。停用时先停止业务投单，再停用厂商计划；核对未完成任务，等登记到期。需要立即失效时走正式设备凭据轮换流程。

## 业务后端调用

`apps/orch-compute/cloud-build.mjs` 只依赖 Web API，可由已有服务的可信构建事件调用。为该服务单独授权标准计算权限，密钥仅保存在服务端密钥存储。不得复制桌面授权、设备 token、厂商凭据或转发用户请求的 `Authorization`。不要将以下代码直接暴露为无认证的公网请求处理器。

```js
import {cloudBusiness} from './cloud-build.mjs';

const builds = cloudBusiness({origin, workspace, refreshToken}); // 或只提供短期 token
const device = await builds.inspect(node_id, identity);
if (device.route !== approvedRoute || device.cents !== approvedCents) throw Error('device changed');
// 从经过鉴权的业务记录读取 key、源码和授权快照。先持久化 key 和计划，再提交一次。
const receipt = await builds.submit({
  key, node_id, identity, cents: approvedCents, files, approved: true,
  route: approvedRoute, deadline: approvedDeadlineMs,
});
// 此后提交方可退出。后续业务事件用原授权、原 key 查询，不能重复提交。
const status = await builds.lookup(key, node_id);
if (status.state === 'succeeded') {
  const {bytes, sha256} = await builds.collect(key, node_id);
  // 交由业务存储，不能直接执行回传文件。
}
```

- `origin` 为受信任的 HTTPS Hub 根地址。`workspace` 固定为授权工作区。`identity` 为 `SHA256([origin,workspace,node_id,launcher_sha256,binary_sha256].join('\n'))` 小写十六进制值，不能从外部请求或未知节点动态接受。`null` 价格不等于零。
- `key` 为业务事件唯一的 32 位小写十六进制串。`files` 是按路径升序排列的 `[path, canonicalBase64]` 数组，最多 64 项、解码后合计 256 KiB，必须含 `main.rs`。仅支持固定的 Linux x86_64 `rustc` 构建，不接受额外命令、环境变量、目的地址或回调。
- 直接 HTTP：`POST /auth/compute/v1/cloud-builds`，标准计算 Bearer + JSON，除上面的提交参数外还要求 `baseline` 为最近一次离线心跳，`digest` 为 `SHA256(UTF8(JSON.stringify(files)))`。客户端会自动补齐。服务先复核资格、短暂锁定原机（最长 30 秒），再创建待审批任务并登记调度。原授权最多 64 个任务，刷新不能重置配额或延长授权上限。短令牌或可续期授权二选一；可续期模式仅在访问前换短令牌，不在写入出错后重放。
- C 的绝对 `deadline` 最多距现在 240 秒；D 大于 240 秒且不超过 1140 秒，登记租约至少覆盖截止后 30 秒。D 的最长等待时间为 15 分钟，必须在截止前 240 秒之前接单。发出执行帧后再限 240 秒。未接单按 `scheduled_poll_timeout` 结束，撤销待审批任务，清掉源码；已发帧但回执丢失不重新发帧。
- `waiting` / `rendezvous` 仅为接收回执。只有原机两次新心跳、单次启动、零退出、原机产物字节校验、进程退出及离线都确认才算成功。若提交响应丢失，只查询原 key；任务已创建但未登记或权限不明时由工作区所有者核对，勿换 key 重发。应在 30 分钟产物保留窗内尽早取件，不能用短期 Hub 状态代替长周期外部验收记录。

## 24 小时限时验收

独立云端授权使用**新的、未兑换的** 1 天标准计算授权。预先确认原机完成单次登记，核准工作区、设备、身份摘要、离线心跳、价格和厂商的有限执行时点。由可信发起端生成随机 32 字节 base64url `proof`，`until` 为 5 分钟后的 Unix 毫秒。按标准授权格式 `renew.86400.<until>.<base64url(SHA256(UTF8("orch-cli:86400:<origin>:<until>:<proof>")))>` 在控制台确认。不得将 proof 发给浏览器或厂商。

仅向固定 Hub 同源 `POST /auth/compute/cloud-trials` 发送 JSON `{proof,until,workspace,node_id,identity,baseline,cents,times,approved:true}`，不携带 Cookie 或 Bearer，不跟随重定向。`times` 为 1–5 个递增的业务投单时点（Unix 毫秒），间隔至少 30 分钟，末单须预留 19 分钟，厂商接单时间宜在每个投单后 6–8 分钟。只接受显式 `null`（未知）或 `0` 报价。原子消耗授权后不产生任何 CLI 或刷新密钥。保存公开挑战去掉 `renew.86400.` 的部分作为查询编号 `code`；响应丢失只查，不重发。相同工作区的标准计算授权可 `POST /auth/compute/v1/cloud-trials` 提交 `{code,action:"status"}` 或 `{code,action:"stop"}`，停止只阻止未交付的后续业务，不强杀已派发作业。

独立的 BrowserGrant DO alarm 不需要浏览器在线。每轮复核父授权，只提交固定的 51 字节探针；先记唯一事件，再交给与业务接口相同的提交流程。超期、离线基线不符或投递不明均停止。AccountHub 核实唯一启动和退出后，发起方再离线拉回实际 ELF 分块核对 SHA-256。下次投单必须接续上次离线心跳。`observing` 表示样本已经收齐，`complete` 表示授权窗口已结束，均不代表整段时间持续在线；要结合厂商运行记录、首末采样间隔和实际事件数评定。记录在授权终止后保留 7 天，不延长计算权限。

## 验收边界

```sh
node .sba/tests/cloud-launch-smoke.mjs --edge-demand
node .sba/tests/cloud-launch-smoke.mjs --edge-demand muse_vm --five-minute-gap
node .sba/tests/cloud-launch-smoke.mjs --edge-demand muse_vm --cloud-trial
```

本地使用合成账户、workerd/SQLite 与 Docker Linux。每种配置先由两个独立的前台进程测试 D，再验证 C；D 的第二次执行由测试容器的独立计时器模拟，不是厂商计划。长间隔试验在 D 已接单等待时重启 workerd，第二个进程在五分钟后才启动。产物校验不执行文件。

生产必须分别保留：厂商原机计划或正式监督器的授权与运行记录、原设备编号、云业务事件与 key、Hub 时间线、唯一启动事件、双心跳、零重试、退出码、离线复取摘要。跨越厂商实际闲置期后再由独立云业务请求复测。只出现原会话、计划存在、新沙箱成功或单次短租约均不足以验收。

### 2027-01-02 验收记录（北京时间）

- 本地三种设备配置的 D、C 共 6 单通过。首次五分钟间隔测试 D 成功，后续 C 因测试期间变更了预约表结构而报 `no such column: credential`。修复后复用原三列表，旧的未绑定凭据预约不能使用。重新从头测试：D `task_s6405f70d2db565523d58276a1107fbb3` 在重启 workerd 后、请求开始 300554 ms 后取得首个新心跳，随后 C `task_s9febf8f87e9cb904d5b6498657aadce4` 成功。业务客户端、CLI 和容器原文件比对均一致：4508112 B，SHA-256 `0477228d535c08716bab766f266c746fbcdea806b42c238ac2d2eaa3095eb3b0`。
- 生产只读检查：14:04–14:43 多次读取原工作区，其中 14:24 使用新业务客户端从本机只读检查。Antigravity `4531ef`、Codex Cloud `616be9`、Muse `319f72` 最后心跳分别为 `1798868644402`、`1798863315768`、`1798868890358`，均未变化。全部 `offline`，无有效驻留、已绑定恢复服务或进行中恢复。没有向生产发起新编译。此前 Muse 的最后两单在完成后 1625 秒和 1732 秒仍能读回成功状态、6 条事件、单次启动及原产物元数据；这不是新一轮恢复。
- 上述检查时尚未部署业务入口，未开始真实长周期验收。后续本地 `--cloud-trial` 在投单前重启 workerd，恢复独立授权定时器后完成 `task_sf8414964fd6ab28a43e6324581381a9a`，离线复取 4508112 B、摘要与容器一致；不是厂商计划验收。
