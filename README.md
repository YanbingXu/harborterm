# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

## 项目背景与开发原则

HarborTerm 源于在 macOS 上获得类似 MobaXterm 的 **SSH 终端 + SFTP 强联动**工作流体验，同时坚持 macOS 原生交互与严格安全边界。产品定位与 V1 范围边界见 [PRODUCT.md](./PRODUCT.md)，工程宪法见 [AGENTS.md](./AGENTS.md)，开源调研与复用依据见 [docs/OPEN_SOURCE_RESEARCH.md](./docs/OPEN_SOURCE_RESEARCH.md)。

## 当前真实进度（严格区分已实测与未验证）

当前生产工作区由根目录 Cargo Workspace（`crates/protocol-ssh`、`crates/core`、`apps/desktop/src-tauri`）与 Tauri v2 + React + `xterm.js` 前端构成，已可打包为带专属 `.icns` 图标的 macOS `.app` 与 `.dmg` 安装镜像。

- **已实现并纳入自动化验证的能力**：
  - **终端与工作区**：本地 `zsh` PTY、36B Raw Binary 帧与原子流控 ACK、多标签页、递归分屏与拖拽调宽、`⌘F` 终端搜索、多行粘贴保护、明暗主题、原生 macOS 菜单。
  - **SSH 与会话管理**：基于加固 MIT `protocol-ssh`（`russh`）的生产 `SshManager`，支持 SQLite v2 会话分组/收藏、单跳 `ProxyJump`（按跳板隔离 `TrustDomain`）、`~/.ssh/config` 白名单安全导入（`B24`）、交互式 Host Key 验证（`HostKeyChanged` 强制阻断）、Keyboard-interactive / OTP 弹窗与作用域受限 macOS Keychain 凭据存储。
  - **联动 SFTP**：同连接复用、不透明 `EntryId`、按 `(paneId, epoch)` 隔离的前端目录状态与请求序号过滤、后端原生文件授权句柄（`grant_id`）上传/下载/Finder 拖拽、OSC 7 主机校验目录跟随、新建目录/重命名/安全删除、5 秒 SFTP 超时快速降级。
  - **M5 远程文件覆盖**：按 [ADR-003](./docs/decisions/ADR-003-sftp-commit-policy.md) 当前保持**禁用**（保留安全下载），待协商真实 `posix-rename@openssh.com` 与持久化恢复状态完备并在条件开关下验证全绿后再开放。
- **尚未达标 / 诚实保留 `NOT_RUN` 或 `BLOCKED` 的项目**：
  - `verify m0..m6/release` 尚未接通完整门禁汇总；`integration` / `ui` / `native`（WDIO/XCUI）与 `benchmark` 套件仍为 `NOT_RUN`。
  - **X11 图形转发实机验证（`X03–X04`）**：`BLOCKED`（待本机安装 XQuartz 并实测远端 Linux GUI / EDA）。
  - **D2 正式签名与公证**：`BLOCKED`（待 Apple Developer ID 证书与公证凭据）。
  - 详细残余缺陷与经独立评审修订后的四阶段路线图见 [docs/ROADMAP.md](./docs/ROADMAP.md)。

## 安装与使用

- 使用手册见 [docs/USER_GUIDE.md](./docs/USER_GUIDE.md)。
- 本地打包产出位置：
  - 应用包：`target/release/bundle/macos/HarborTerm.app`
  - 拖拽安装镜像：`target/release/bundle/dmg/HarborTerm_0.1.0_aarch64.dmg`

## 统一工程命令入口

```bash
./tools/project doctor         # 严格只读环境检查（不写文件、不装依赖）
./tools/project test unit      # 前端 typecheck/build + Rust harborterm-core Release 单测
./tools/project test ssh       # 隔离 OpenSSH 9.9p2 夹具 + 生产 SshManager 互操作回归
./tools/project build release  # D1 工程打包（macOS 15+ .app + 零测试桥校验）
./tools/project verify m0-0    # M0-0 门禁校验（如实输出 PASS/FAIL/INCONCLUSIVE）
./tools/project evidence collect # 汇总不可变脱敏验收证据
```

## 文档与受保护契约索引

- **受保护基线**（不得在普通功能 PR 中修改）：[AGENTS.md](./AGENTS.md)、[SECURITY.md](./SECURITY.md)、[RELEASE.md](./RELEASE.md)、[acceptance/manifest.yaml](./acceptance/manifest.yaml)、[contracts/session.md](./contracts/session.md)、[contracts/terminal.md](./contracts/terminal.md)、[contracts/files.md](./contracts/files.md)
- **产品与架构**：[PRODUCT.md](./PRODUCT.md)、[DESIGN.md](./DESIGN.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)
- **路线图与手册**：[docs/ROADMAP.md](./docs/ROADMAP.md)、[docs/USER_GUIDE.md](./docs/USER_GUIDE.md)
- **架构决策记录（ADR-001 ~ ADR-008）**：[docs/decisions/](./docs/decisions/)
