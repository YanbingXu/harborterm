# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的精品开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

HarborTerm 致力于在 macOS 上提供类似 MobaXterm 的 **SSH 终端 + SFTP 强联动**核心工作流，同时坚持 macOS 原生交互与高标准安全边界。

## 核心特性（当前 Beta）

- **macOS 原生桌面体验**：完整 macOS 屏幕顶部菜单栏（`会话 / 编辑 / 搜索 / 转到 / 查看 / 工具 / 窗口 / 帮助`）、Overlay 标题栏拖拽与双击缩放、精简标题栏 + 统一线性 SVG 图标、标签 `×` / 中键关闭、可拖拽调宽侧边栏（200px–420px）与分段控件。
- **原生多标签与递归多开分屏**：基于 Tauri v2 + `xterm.js` + `portable-pty`，36B Raw Binary 帧与全应用共享 16 MiB 原子流控 ACK；支持任意嵌套分屏（`⌘D` / `⇧⌘D` / 拖拽调宽）、`⌘F` 终端搜索与多行粘贴安全确认（原始 `Uint8Array` 字节流零改写直通 xterm，保障跨帧 UTF-8/Emoji/ANSI/OSC 7 完整无损）。
- **高频提效套件**：
  - **`⌘K` 全局命令面板**：居中模糊搜索 SSH 会话（`Enter` 新标签 / `⌥Enter` 分屏）、常用片段与窗口快捷动作；
  - **右侧「历史命令 + 常用片段 (Snippets)」抽屉（`⇧⌘H`）**：基于标准 **Shell Integration（OSC 633）**——本地 `zsh` 通过无侵入临时 `ZDOTDIR` `preexec` hook 开箱即用，远端 Bash/zsh 提供一键启用引导；自动历史严格**仅存内存且会话隔离**（零被动按键采集，绝不捕获无回显密码/OTP），单击填入前拒绝控制字符防意外执行，点击 `▶` 独立执行，一键星标收藏为持久化「常用片段」；
  - **底部 24px 状态栏与远程资源监控**：独立只读 SSH 通道每 4s 采样 Linux CPU / 内存 / 磁盘 / 网络（点击展开详情卡片，非 Linux 静默隐藏）；
  - **可视化 SSH `-L` 本地端口转发**：一键启停 Jupyter / TensorBoard / Web 端口映射（仅绑 `127.0.0.1`，关闭会话或远端退出时自动回收）；
  - **终端 `⌘+点击` 联动与 MobaXterm 手感**：`⌘+点击` URL 打开默认浏览器、远端路径直跳 SFTP；`⌘,` 内支持开启基于原生 UTF-8 `pbcopy`/`pbpaste` 桥接的「选中即复制」与「右键粘贴」。
- **外观与偏好设置（`⌘,`）**：默认跟随 macOS 浅/深色系统外观，内置 6 套 16 色配色方案（Harbor Dark、GitHub Light、Tokyo Night、One Dark、Solarized Dark/Light），支持自定义字体/字号/行高/光标、WebGL 渲染开关与 `⌘+`/`⌘-`/`⌘0` 全局缩放。
- **安全 SSH 会话管理**：基于加固 MIT `protocol-ssh`（`russh`），支持分组/收藏/会话颜色标识、每会话 `Startup Command`、单跳 `ProxyJump`（按跳板无碰撞隔离 `TrustDomain`）、`~/.ssh/config` 纯静态防碰撞白名单导入（阻断 `Match`/`ProxyCommand`/`LocalCommand`）、Fail-Closed Host Key 信任库校验（不可读返回 `TRUST_STORE_UNAVAILABLE`，变更强制阻断）、不自动复用密码的显式 RFC 4256 Keyboard-interactive/OTP 队列弹窗、连接阶段即时取消（`cancel_ssh_connect`）、`5s × 3` Keepalive 以及密码学绑定完整认证身份的 macOS Keychain 凭据托管。
- **同连接强联动 SFTP**：切换 SSH 分屏自动同步侧边栏（零二次认证），支持按 `(paneId, epoch)` 隔离状态、后端一次性文件授权句柄（`grant_id`）上传/下载/Finder 拖拽、全局并发传输上限 2 与协作式取消清理、下载默认防静默覆盖、OSC 7 主机防错目录跟随、隐藏文件 `.*` 开关、新建目录/重命名/安全删除；M5 原文件覆盖在全部 M5 门禁通过前保持生产锁定。
- **X11 图形转发就绪（Linux GUI / EDA）**：内置本地 XQuartz/DISPLAY 探测与随机代理 `MIT-MAGIC-COOKIE-1` 转发接线（本机未安装 XQuartz 时优雅降级，不阻断 SSH/SFTP；真实 GUI 窗口转发需安装 XQuartz 后使用）。

## 从源码构建与打包

前置依赖：macOS 15+ (`arm64`)、Xcode Command Line Tools、Rust (`cargo`)、Node.js 与 `pnpm`。

```bash
# 1. 环境只读诊断
./tools/project doctor

# 2. 安装前端依赖
pnpm --dir apps/desktop install

# 3. 运行单元测试与前端构建
./tools/project test unit

# 4. 运行真实隔离 OpenSSH 9.9p2 互操作测试（零个人 ~/.ssh 读取）
./tools/project test ssh

# 5. 生成离线 SBOM 与 Apache-2.0 依赖许可证审计
./tools/project audit

# 6. 构建 macOS Release .app（产出 target/release/bundle/macos/HarborTerm.app）
./tools/project build release
```

## 文档导航

- **使用手册**：[docs/USER_GUIDE.md](./docs/USER_GUIDE.md)
- **阶段路线图**：[docs/ROADMAP.md](./docs/ROADMAP.md)
- **架构决策记录（ADR-001 ~ ADR-008）**：[docs/decisions/](./docs/decisions/)
- **产品定位与视觉规范**：[PRODUCT.md](./PRODUCT.md) · [DESIGN.md](./DESIGN.md) · [ARCHITECTURE.md](./ARCHITECTURE.md)
- **安全模型与发布规范**：[SECURITY.md](./SECURITY.md) · [RELEASE.md](./RELEASE.md)
- **工程宪法与验收基线**：[AGENTS.md](./AGENTS.md) · [acceptance/manifest.yaml](./acceptance/manifest.yaml)

## 开源许可与致谢

本项目采用 [Apache-2.0](./LICENSE) 开源协议；第三方复用与归属声明见 [NOTICE](./NOTICE)。
