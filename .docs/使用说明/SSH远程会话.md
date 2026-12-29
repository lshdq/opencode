# 用 SSH 继续另一台电脑的 OpenCode 会话

A 是运行任务的电脑，B 是访问端，C 是双方都能登录且可信的 SSH 中转机。A、B 可以位于不同内网。两段 SSH 均终止在 C，C 的管理员可以看到转发的数据。授权范围为整个 OpenCode 实例，端口隔离不代表数据库隔离。

## 1. 准备 SSH
在 A、B 的 ~/.ssh/config（Windows 为 %USERPROFILE%\.ssh\config）分别设置别名。密钥可以不同，公钥分别授权给 C 的 SSH 账户。

```sshconfig
Host my-server
    HostName 203.0.113.10
    User relay
    Port 22
    IdentityFile D:/ssh/keys/server_ed25519
    IdentitiesOnly yes
```

将示例地址替换成实际 IP。C 允许端口转发，sshd 的 GatewayPorts 使用 no（推荐）或 clientspecified，不能是 yes，否则可能强制监听公网。A、B 先各自运行 ssh my-server 核对主机指纹；带口令私钥预先加入 ssh-agent。A 要能用 ssh -o BatchMode=yes my-server 非交互登录。建议别名专用，不要给它附加其他转发或后台运行配置。

## 2. 配置 A
在用户级 OpenCode 配置目录（通常为 ~/.config/opencode，或使用 XDG_CONFIG_HOME 下的 opencode，显式指定 OPENCODE_CONFIG_DIR 时用该目录）创建 remote.jsonc：

```jsonc
{
  "profiles": {
    "工作1": { "ssh": "my-server", "port": 14096 },
    "工作2": { "ssh": "my-server", "port": 14097 }
  }
}
```

每个配置只填写 SSH 别名 `ssh` 和 C 上的转发端口 `port`。同一实例的所有配置共用该实例启动时读取的 `OPENCODE_REMOTE_PASSWORD`。这是 OpenCode 登录密码，不是 SSH 密码。建议用密码管理器生成长随机密码；使用 Web 或 Desktop 登录时请用可打印 ASCII 字符，客户端的 Basic 编码不支持中文等字符。

在 A 的 PowerShell 7 中以掩码输入密码，然后在同一终端启动独立实例：

```powershell
$env:OPENCODE_REMOTE_PASSWORD = Read-Host '本实例的 OpenCode 远程密码' -MaskInput
opencode --standalone
```

如果已全局关闭共享服务，也可直接运行 `opencode`。启动 TUI 时，客户端只向它自己启动的独立服务传递远程密码。使用共享服务或通过 `--server` 连接已有服务时，不提供 `/remote` 命令。

在运行任务的 TUI 中输入 `/remote`，选择配置后才会建立 SSH 隧道。缺少 `remote.jsonc` 时会提示配置。未设置 `OPENCODE_REMOTE_PASSWORD`、值为空或全为空白时仍可查看配置列表，但不能连接。有效密码中的首尾空格会保留。

A 的本地端口仍随机，任务和会话无需重启。若要同时运行多个实例，请为它们选择不同的 C 端口。每个实例使用自己启动时的密码；如需不同密码，可在各自的终端分别设置同名变量后启动。修改变量不影响已运行的实例。

## 3. 在 B 上连接
从 A 的菜单复制 B 端命令，或手动运行以下命令并保持窗口打开：

```powershell
ssh -N -T -o ExitOnForwardFailure=yes -L 127.0.0.1:14096:127.0.0.1:14096 my-server
```

等 A 显示连接成功后，在 B 另开终端，用 `OPENCODE_PASSWORD` 输入 A 上目标实例启动时设置的远程密码。连接后在 `/sessions` 选择原会话（Ctrl+A 切换全部项目）。

```powershell
$env:OPENCODE_PASSWORD = Read-Host 'A 上目标实例的 OpenCode 远程密码' -MaskInput
opencode --server http://127.0.0.1:14096
```

也可在 Desktop 添加该服务器，或在 A 的构建包含 Web UI 时用浏览器打开 http://127.0.0.1:14096，选择密码登录。用户名如需填写是 opencode。此路径不使用配对链接。Windows 构建需要给 packages/cli/script/build-win.ps1 加 -WithWebUI；默认精简构建未内嵌网页。

## 4. 切换、关闭和排错
- A 用 `/remote` 查看状态、切换或关闭。切换配置会先关闭原隧道，**不会更换该实例的密码**。例如从“工作1”切到“工作2”，连接成功后，B 按新命令重新建立转发并连接新地址（示例中将 `14096` 都改为 `14097`），仍用原密码登录。
- 每次选择配置后，首次连接遇到网络错误会依次等待 1、2、4、8、16 秒再试，之后每次等待 30 秒。端口占用、认证失败、转发确认超时或策略拒绝等其他错误会停止首次连接，排除问题后请重新选择配置。
- 当 A 显示 `Connected` 后，隧道异常断开时，无论遇到哪类错误，A 都会用原配置、原中转端口自动重连。前 5 次依次等待 1、2、4、8、16 秒，之后每次失败清理完毕再等 60 秒，不限次数。`/remote` 显示失败原因和重试间隔。恢复成功后再次断开，从 1 秒重新开始。
- 保持 A 电脑和 TUI 运行。关闭远程访问、切换配置或退出实例会取消原隧道的重试。策略撤销会立即断开，重试仍须通过策略检查才能恢复访问。B 的 SSH 命令若退出则需重新运行。
- 排查断线时，在 A 的应用日志中搜索 `SSH remote tunnel`。`retrying` 记录失败类别和重试间隔（秒），`recovered` 的时间戳表示恢复连接的时刻。
- 中转端口占用：A 不会接管占用端口的连接。可等待原端口释放，或在 A 另选空闲配置。B 本地端口冲突时，仅替换 -L 的第一个端口和访问地址，例如 -L 127.0.0.1:24096:127.0.0.1:14096。
- 认证失败：区分 SSH 主机/密钥错误与 OpenCode 固定密码错误；核对 B 转发到目标实例当前使用的 C 端口，且输入的是该实例启动时的密码。策略禁止远程连接时联系管理员。
- 每次启用后可在 C 用 ss -lnt 查看中转端口，应只监听回环地址。
