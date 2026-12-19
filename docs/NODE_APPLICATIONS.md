# 节点工作区与应用接入

节点是受信任的本机执行者，不是多租户代码沙箱。只授予需要的项目、应用和操作系统权限。上传的命令、参数、输出和应用响应均可能进入任务记录，不要传入长期凭据。

## 登记与路由

- 未指定 `--projects-root` 可以不发布项目。显式目录不可用或 `.project-origin.json` 无效会在配对前拒绝启动。只登记项目根下的普通一级目录，忽略以 `.`、`_` 开头的名称和 `Release`；Git 分支是可选提示。执行本地计划时复核项目与已发布路径，并重新检查目录。不要用 Junction、符号链接或目录替换切换项目。
- `--apps-dir` 指向本机可信目录。每个 UTF-8 TOML 文件一个应用，最多 64 个文件，每个不超过 64 KiB。清单不接受未知字段；`app_id` 限 ASCII 字母、数字、点、横线和下划线，最长 128 字节，不区分大小写，不能重复或占用 `loom`、`beaver`。错误清单整批拒绝。修改后重启节点。
- 内置 Loom、Beaver 默认探测本机端口，支持 IP 或 `localhost`，不在同步启动路径解析任意外部 DNS。未配健康路径的通用应用只确认静态登记，不保证已启动。不要用 `ORCH_ASSUME_APPS_HEALTHY=1` 代替验收。

## HTTP

```toml
app_id = "reports"
display_name = "报表"
[trigger]
type = "http_webhook"
base_url = "http://127.0.0.1:7610/api"
health_path = "ready"
bearer_env = "ORCH_WEBHOOK_REPORTS"
```

`health_path`、`bearer_env` 均可省略。启用探活后，启动时用相同鉴权 GET 健康路径，2 秒超时，只有 2xx 健康；这不是持续探测。上例的 `action="daily/run"` 向 `/api/daily/run` POST JSON 参数。基址不得含凭据、查询或片段；操作路径只允许非空 ASCII 安全段（字母、数字、`.-_~`），不接受 `.`、`..` 或编码跳转。不跟随重定向。

**升级注意**：鉴权变量须为 `ORCH_WEBHOOK_` 开头且有非空后缀的专用环境变量，不能引用主管凭据。先在节点服务环境配置，再调整清单；不得直接把令牌写入 TOML。变量缺失、空白或格式非法不会降级为匿名请求。明文 HTTP 仅允许 `localhost` 和回环 IP，局域网也须配置受信 HTTPS；没有 Bearer 的清单同样检查，不能依靠 HTTP 跳转。完整接收响应后以 2xx 判成功；连接上限 5 秒、HTTP 请求上限 60 秒，另受任务时限约束。日志只留有界预览。

## 本机 IPC

```toml
app_id = "export"
display_name = "本机导出"
[trigger]
type = "local_ipc"
pipe_or_socket_path = '\\.\pipe\orch-export'
```

Windows 服务端创建本机双向命名管道，名称限 1–240 个字母、数字、点、横线和下划线。Unix 使用绝对路径的 Unix socket。服务端须限制本机访问权限；随机收据只关联投递，不认证进程。**不再支持向普通文件写入或只写不回执。**

一次连接一次 UTF-8 JSONL 请求与响应，两端都要发送行尾换行。请求 JSON 最多 2 MiB，响应含行尾最多 4096 字节，必须只有下列回执字段。示例：

```json
{"action":"save","params":{"report":"demo"},"delivery_id":"0123456789abcdef0123456789abcdef"}
{"delivery_id":"0123456789abcdef0123456789abcdef","accepted":true}
```

每次投递使用新的 32 位十六进制 ID，服务端确认收件后原样回传。默认等待 60 秒，可配置任务时限。成功只表示应用接收，不代表导出完成。回执丢失、取消或超时不证明未执行，重试前先查业务状态；需跨尝试去重时由调用方提供稳定的业务 ID。

## 托管 CLI

```toml
app_id = "checker"
display_name = "本机检查"
[trigger]
type = "managed_cli"
executable = 'C:\Apps\Checker\check.exe'
default_args = ["--json"]
working_dir = 'C:\Apps\Checker'
```

节点依次传入固定参数、操作名和非空的 JSON 参数（`null` 不追加），不是 shell 命令串。工作目录可省略，默认系统临时目录；若显式配置 `working_dir`，节点启动时会在配对前通过真实本机目录校验（缺失或符号链接/目录联接会导致整批 `--apps-dir` 清单拒绝启动）。请显式指定受控的绝对可执行文件路径，并由应用自身校验操作及参数。退出码 0 才表示成功。启动子进程会过滤主管变量，普通工具链环境仍可继承。显式业务租约按请求顺序注入，不把仅供工作区准备的自动下载票据传给程序。
