# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的精品开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

HarborTerm 致力于在 macOS 上提供类似 MobaXterm 的 **SSH 终端 + SFTP 强联动**核心工作流，同时坚持 macOS 原生交互与高标准安全边界。

## 核心特性（当前 Beta）

- **原生多标签与递归多开分屏**：基于 Tauri v2 + `xterm.js` + `portable-pty`，36B Raw Binary 帧与原子流控 ACK；支持任意嵌套分屏（`⌘D` / `⇧⌘D` / 拖拽调宽）、`⌘F` 终端搜索、多行粘贴安全确认。
- **外观与偏好设置（`⌘,`）**：默认跟随 macOS 浅/深色系统外观，内置 6 套 16 色配色方案（Harbor Dark、GitHub Light、Tokyo Night、One Dark、Solarized Dark/Light），支持自定义字体/字号/行高/光标与 `⌘+`/`⌘-`/`⌘0` 全局缩放。
- **安全 SSH 会话管理**：基于加固 MIT `protocol-ssh`（`russh`），支持分组/收藏、单跳 `ProxyJump`（按跳板无碰撞隔离 `TrustDomain`）、`~/.ssh/config` 纯静态白名单导入（阻断 `Match`/`ProxyCommand`/`LocalCommand`）、交互式 Host Key 验证（变更强制阻断）、RFC 4256 Keyboard-interactive/OTP 弹窗、以及密码学绑定完整认证身份的 macOS Keychain 凭据托管。
- **同连接强联动 SFTP**：切换 SSH 分屏自动同步侧边栏（零二次认证），支持按 `(paneId, epoch)` 隔离状态、后端一次性文件授权句柄（`grant_id`）上传/下载/Finder 拖拽、OSC 7 主机防错目录跟随、新建目录/重命名/安全删除、逐项传输取消，以及基于 `russh-sftp 4.0.0` 真 `posix-rename@openssh.com` 与远端 SHA-256 复检的条件远程编辑（`⌘,` 中默认关闭）。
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
