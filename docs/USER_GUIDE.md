# HarborTerm 使用手册（Beta）

> 本手册仅描述当前生产构建已实际落地的功能，不涵盖尚未开启或处于 `BLOCKED` 状态的规划特性。

## 1. 安装与本地数据位置

- **安装**：双击 `HarborTerm_0.1.0_aarch64.dmg`，将 `HarborTerm.app` 拖入 `Applications` 文件夹，之后即可通过 Spotlight（`⌘Space`）、Launchpad 或 Dock 启动。
- **本地数据目录**：`~/Library/Application Support/HarborTerm/`
  - `harborterm.sqlite`：SSH 会话配置（绝不保存密码、口令或私钥内容）。
  - `known_hosts`：直连主机指纹库（不修改个人 `~/.ssh/known_hosts`）。
  - `known_hosts.via_<jump>_<port>`：按跳板机物理隔离的 `ProxyJump` 目标主机指纹库。
- **macOS Keychain**：仅在你主动勾选 `Save in macOS Keychain` 时，将对应会话的密码/口令保存在服务名 `org.harborterm.desktop` 下（与主机/端口/用户/认证方式/跳板机指纹绑定，变更自动撤销）。

## 2. 常用快捷键与原生菜单栏

HarborTerm 提供完整的 macOS 屏幕顶部原生菜单栏（`会话 / 编辑 / 搜索 / 转到 / 查看 / 工具 / 窗口 / 帮助`），核心快捷键如下：

| 快捷键 | 功能 |
| :--- | :--- |
| `⌘K` | 打开居中**全局命令面板**（模糊搜索 SSH 会话、`Enter` 新标签、`⌥Enter` 分屏打开、触发片段与窗口动作） |
| `⌘T` | 新建本地 `zsh` 标签页 |
| `⌘D` / `⇧⌘D` | 将当前聚焦分屏左右 / 上下拆分（支持多级分屏，单窗口上限 16 屏） |
| `⌘W` | 关闭当前聚焦分屏（单屏时关闭当前标签；标签支持点击 `×` 或中键关闭） |
| `⇧⌘H` | 展开 / 收起右侧**「历史命令 + 常用片段」**抽屉（默认展开） |
| `⇧⌘I` | 开启 / 关闭**多窗格同步输入（Multi-Exec）**（分屏时生效，开启后橙色边框提示） |
| `⌘F` | 打开终端内搜索栏（`Aa` 大小写、`Enter`/`⇧Enter` 跳转、`Esc` 关闭） |
| `⌘\` | 展开 / 收起左侧边栏（Sessions / SFTP，右边缘支持拖拽调节宽度 200px–420px） |
| `⌘1`–`⌘9` / `⇧⌘[` `⇧⌘]` | 切换标签页 |
| `⌘,` | 打开终端外观与偏好设置 |
| `⌘+` / `⌘-` / `⌘0` | 放大 / 缩小 / 重置终端字号（所有分屏实时生效并同步 PTY 行列） |
| `⌘C` / `⌘V` | 复制 / 粘贴（包含换行符的多行粘贴会自动弹出预览确认框） |
| `⌘+点击` | 点击终端内 `http(s)://` URL 用默认浏览器打开；点击远端绝对路径自动联动左侧 SFTP 跳转 |

## 3. 会话管理、Startup Command 与认证

1. **新建 SSH 会话**：点击 `Sessions` 顶部 `+`，支持 `Private Key File`、`Password`、`SSH Agent`，可配置分组（Group）、单跳跳板机（`Via Jump`）、`Forward X11` 以及可选的 **Startup Command**（连接成功后自动发送的初始命令，如 `wsl`）。
2. **安全导入 `~/.ssh/config`**：点击导入图标，使用纯静态白名单解析（绝不调用 `ssh -G`），自动阻断并报告 `Match`、`ProxyCommand`、`LocalCommand`、`KnownHostsCommand`、`Include`、`RemoteCommand` 与端口转发指令。
3. **会话行操作**：
   - 左侧彩色圆点：点击在 6 色间循环切换**会话颜色标识**（同步到顶部标签点与激活标签顶部细色条）；
   - `☆/★`：置顶收藏；
   - 点击会话名称：新标签打开；
   - 悬停右侧图标：编辑 `Startup Command`、手动输入密码/口令重连、分屏打开、删除（带二次确认弹窗防误删）。
4. **安全验证**：
   - 首次连接未知主机必须人工确认指纹（`Trust & Save` / `Trust Once` / `Reject`）；已知主机密钥变更时强制阻断（`HOST_KEY_CHANGED`）。
   - 支持 RFC 4256 Keyboard-interactive / OTP 多因素交互弹窗。

## 4. 联动 SFTP 文件栏

- 聚焦任意已连接的 SSH 标签或分屏时，左侧 `SFTP` 栏自动切换到该服务器（复用同一 SSH 连接，无二次认证），且每个 `(paneId, epoch)` 的目录状态彼此隔离。
- **OSC 7 目录自动跟随**：开启 `跟随` 后，终端内切换目录可自动同步 SFTP 路径；若检测到主机名不匹配会拒绝跟随，手动点击目录或输入路径时会自动暂停跟随。
- **隐藏文件与操作**：支持 `.*` 一键切换点文件显示；点击 `上传` 或直接从 Finder 拖入窗口上传（全屏提示目标 `user@host:目录`）；悬停文件行可下载、重命名、安全删除，活跃传输支持逐项取消。
- **远程文件原地编辑（M5 条件功能）**：默认关闭；如需使用，可在 `⌘,` 设置面板中勾选 `Enable Remote Edit & Explicit Atomic Save Back (M5)`。开启后用本机默认编辑器打开受限副本，改完点击 `Save Back` 通过 `posix-rename@openssh.com` 真原子替换回传（含远端元数据 + SHA-256 冲突检测，且关闭分屏绝不删除未保存的本地副本）。

## 5. 提效抽屉、底部状态栏与 SSH 端口转发

- **右侧「历史命令 + 常用片段」抽屉（`⇧⌘H`）**：
  - 自动记录你在终端回车执行的命令（自动过滤含 `password` / `token` / `secret` 等敏感词的命令），支持按当前会话或全局过滤；
  - **单击**将命令填回终端命令行（方便修改参数），**双击**直接执行，点 `☆` 一键收藏为永久「常用片段」。
- **底部 24px 状态栏与远程资源监控**：
  - 左侧显示当前会话身份与同步输入状态；
  - 中段每 4 秒通过独立只读 SSH 通道采样 Linux 远端 `CPU / 内存 / 磁盘 / 网络`，点击展开资源详情卡片（非 Linux 主机自动静默隐藏，可在 `⌘,` 或 `查看` 菜单开关）；
  - 右侧提供 `Tunnels` 端口转发入口、`Follow` 快捷切换、字号重置与 `Opt=Meta` / `WebGL` 状态徽标。
- **可视化 SSH `-L` 本地端口转发**：点击底部 `Tunnels`、菜单 `工具 → SSH 端口转发` 或 `⌘K` 打开，内置 Jupyter (`8888`) / TensorBoard (`6006`) / Web (`8080`) 预设，仅监听本机 `127.0.0.1`，关闭会话时自动回收。

## 6. 偏好设置（`⌘,`）

- 外观与配色：跟随系统 / 暗色 / 亮色 + 6 套配色方案（Harbor Dark、GitHub Light、Tokyo Night、One Dark、Solarized Dark/Light）；
- 排版与光标：字体家族、字号（10–24px）、行高、光标样式与闪烁；
- 交互与手感：`Option as Meta`、多行粘贴保护、**Copy on Select（选中即复制）**、**Right-Click Paste（右键粘贴）**、**Log Keyword Highlighting（普通缓冲区自动弱着色 `ERROR`/`WARN`/`FAILED`）**、远程资源监控开关、WebGL GPU 渲染开关（当前窗格）以及 M5 条件远程编辑开关。
