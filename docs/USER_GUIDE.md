# HarborTerm 使用手册（Beta）

> 本手册仅描述当前生产构建已实际落地的功能，不涵盖尚未开启或处于 `BLOCKED` 状态的规划特性。

## 1. 安装与本地数据位置

- **安装**：双击 `HarborTerm_0.1.0_aarch64.dmg`，将 `HarborTerm.app` 拖入 `Applications` 文件夹，之后即可通过 Spotlight（`⌘Space`）、Launchpad 或 Dock 启动。
- **本地数据目录**：`~/Library/Application Support/HarborTerm/`
  - `harborterm.sqlite`：SSH 会话配置（绝不保存密码、口令或私钥内容）。
  - `known_hosts`：直连主机指纹库（不修改个人 `~/.ssh/known_hosts`）。
  - `known_hosts.via_<jump>_<port>`：按跳板机物理隔离的 `ProxyJump` 目标主机指纹库。
- **macOS Keychain**：仅在你主动勾选 `Save in macOS Keychain` 时，将对应会话的密码/口令保存在服务名 `org.harborterm.desktop` 下。

## 2. 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `⌘T` | 新建本地 `zsh` 标签页 |
| `⌘D` | 将当前聚焦分屏左右拆分（支持多级分屏，单窗口上限 16 屏） |
| `⇧⌘D` | 将当前聚焦分屏上下拆分 |
| `⌘W` | 关闭当前聚焦分屏（单屏时关闭当前标签） |
| `⌘F` | 打开终端内搜索栏（`Aa` 大小写、`Enter`/`⇧Enter` 跳转、`Esc` 关闭） |
| `⌘\` | 展开 / 收起左侧边栏（Sessions / SFTP） |
| `⌘1` ~ `⌘9` | 切换第 1 ~ 9 个标签页 |
| `⌘,` | 打开终端外观与偏好设置（字体/字号/配色/光标/跟随系统） |
| `⌘+` / `⌘-` / `⌘0` | 放大 / 缩小 / 重置终端字号（所有分屏实时生效并同步 PTY 行列） |
| `⌘C` / `⌘V` | 复制 / 粘贴（包含换行符的多行粘贴会自动弹出预览确认框） |

## 3. 会话管理与认证

1. **新建 SSH 会话**：点击 `Sessions` 顶部 `+ SSH`，支持 `Private Key File`、`Password`、`SSH Agent`，可配置分组（Group）和单跳跳板机（`Via Jump`）。
2. **安全导入 `~/.ssh/config`**：点击 `Import`，使用纯静态白名单解析（绝不调用 `ssh -G`），自动阻断并报告 `Match`、`ProxyCommand`、`LocalCommand`、`KnownHostsCommand`、`Include`、`RemoteCommand` 与端口转发指令。
3. **会话行操作**：
   - `☆/★`：置顶收藏；
   - 点击会话名称：新标签打开；
   - `🔑`：手动输入密码或加密私钥口令；
   - `◫`：在当前标签右侧分屏打开；
   - `×`：删除配置（并尝试清理对应 Keychain 条目）。
4. **安全验证**：
   - 首次连接未知主机必须人工确认指纹（`Trust & Save` / `Trust Once` / `Reject`）；已知主机密钥变更时强制阻断（`HOST_KEY_CHANGED`）。
   - 支持 RFC 4256 Keyboard-interactive / OTP 多因素交互弹窗。

## 4. 联动 SFTP 文件栏

- 聚焦任意已连接的 SSH 标签或分屏时，左侧 `SFTP` 栏自动切换到该服务器（复用同一 SSH 连接，无二次认证），且每个 `(paneId, epoch)` 的目录状态彼此隔离。
- **OSC 7 目录自动跟随**：开启 `Follow: ON` 后，终端内切换目录可自动同步 SFTP 路径；若检测到主机名不匹配会拒绝跟随，手动点击目录或输入路径时会自动暂停跟随（`Paused (manual)`）。
- **上传与下载**：
  - 点击 `Upload` 通过系统原生文件对话框授权上传，或直接从 Finder 将文件拖入窗口（全屏提示目标 `user@host:目录`）；
  - 点击文件右侧 `⬇` 通过原生保存框下载、`✎` 重命名（不覆盖同名目标）、`×` 安全删除（无递归删非空目录）；
  - 顶部 `+ Folder` 新建远程目录，`Reconnect` 一键重连。
- **远程文件原地编辑（M5 条件功能）**：默认关闭；如需使用，可在 `⌘,` 设置面板中勾选 `Enable Remote Edit & Explicit Atomic Save Back (M5)`。开启后，点击文件右侧 `📝` 用本机默认编辑器打开受限副本，改完点击 `Save Back` 通过 `posix-rename@openssh.com` 真原子替换回传（自动做远端元数据 + SHA-256 冲突检测，且关闭分屏绝不删除未保存的本地副本）。

## 5. 标题栏开关与偏好设置（`⌘,`）

- `WebGL: ON/OFF`：切换终端 WebGL 渲染（上下文丢失自动降级默认渲染器）。
- `Opt=Meta: ON/OFF`：将 macOS `Option` 键映射为终端 `Meta/Alt`（自动持久化）。
- `◐ System / ☾ Dark / ☀ Light`：循环切换跟随 macOS 系统外观 / 暗色 / 亮色。
- `⚙`（或按 `⌘,` / 菜单 `HarborTerm → Settings...`）：自定义终端配色方案（Harbor Dark、GitHub Light、Tokyo Night、One Dark、Solarized Dark/Light）、字体家族、字号（10–24px）、行高、光标样式与闪烁、以及多行粘贴保护开关，所有设置自动持久化保存。
