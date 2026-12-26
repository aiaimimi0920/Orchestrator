# 自由设备：ssh配对

`orch配对` 由 `orch-node` 主动连接 Hub。`ssh配对` 由原生 `orch-daemon` 通过系统 OpenSSH 主动连接 Linux，不安装常驻节点。Cloudflare / NAccount 工作区不提供此连接器。

## 准备主机

1. 在 Linux 上准备专用低权限账号、Python 3、已检出的项目和构建工具。项目目录必须是已有、可读写、可进入的绝对真实路径，不含符号链接或尾部斜杠。非交互登录环境必须能找到 `python3` 和需要的工具。
2. 在 Hub 上准备专用私钥和 `known_hosts`，从可信渠道核对主机密钥；自定义端口用 `[host]:port` 格式。私钥应仅供运行 Hub 的账号读取，不使用密码、交互提示、SSH Agent 或自动接受主机密钥。不要把凭据或真实配置放进源码库。
3. 将以下示例替换为实际信息，保存为 Hub 机器上的 UTF-8 JSON 文件。Windows 上配置和密钥均使用本机 C: 绝对路径；Linux 上改用本地绝对路径。最多 32 项，每项绑定一个项目和工作目录。

```json
[
  {
    "host": "builder.example.org",
    "user": "builder",
    "port": 22,
    "identity_file": "C:/OrchPrivate/id_ed25519",
    "known_hosts": "C:/OrchPrivate/known_hosts",
    "project": "demo",
    "directory": "/srv/build/demo"
  }
]
```

启动原生 Hub 前，在同一终端设置配置路径（其余启动参数和认证沿用 README）：

```powershell
$env:ORCH_SSH_TARGETS = 'C:/OrchPrivate/targets.json'
```

未设置时 SSH 默认关闭。配置有误会阻止启动。网页只列出授权目标，不接收地址、私钥或密钥路径。

## 配对与执行

1. 进入「计算单元池 → 添加单元 → 自由设备 → ssh配对」，选择主机，可选填单元名称，点击「验证并配对」。通过主机密钥、登录、目录及资源探测后，设备才会注册。重启后会重新探测已配对目标；空闲时约每 30 秒探测一次。
2. 展开设备「详情 → 新建任务」，核对指定设备及项目。例如命令填 `cargo`，参数逐行填 `build` 和 `--locked`。提交后，在待审批任务中核对完整命令和参数再批准。SSH 不参加自动选机，每个目标同时执行一条命令；不支持额外环境变量、资源租约、Agent 会话、自动重试或源码同步。
3. 返回任务详情查看退出码及日志。标准输出与错误合并，结束时回传前 32 KiB。默认超时 600 秒，范围 10–7200 秒。取消会关闭 SSH 通道，远端程序检测到 EOF 后尝试终止进程组；网络中断或后台进程脱离时不能保证已终止，重试前先核对远端状态。
4. 在「设备管理」移除设备可停止自动重连；若不再允许配对，移除对应配置并重启 Hub，必要时在远端撤销公钥。更改目标配置会生成新设备 ID，旧任务不会转给新地址。

**工作目录不是沙箱。** 经审批的命令拥有该 SSH 账号的权限。只接入可信主机，使用隔离的构建账号或容器；不要在命令、参数或日志中放置秘密。

## 本机回环验证

执行 `cargo build -p orch-daemon --locked` 后运行 `python -B apps/orch-daemon/tests/ssh_loopback.py`。需要 Python、Paramiko、OpenSSH；Windows 还需 WSL Ubuntu。测试使用临时数据库和密钥、仅监听回环地址的 SSH 测试服务及固定命令，不读取真实目标配置或修改已有节点。
