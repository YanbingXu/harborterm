# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

## 项目背景与开发方式

HarborTerm 源于用户希望在 Mac 上使用 MobaXterm 工作体验的需求。项目选择独立开发 macOS 同类产品，围绕会话管理、SSH 终端、联动 SFTP、文件传输和 X11/Linux GUI/EDA 工作流逐步交付，并做好 Mac 的原生交互。产品背景与版本边界见 [PRODUCT.md](./PRODUCT.md)。

**先理解任务，再检索有效且持续维护的开源项目与社区，核验实际可行性，比较参考、复用、二次开发和继续自研，再进入实现。** 维护历史短可以接受，重点核验当前维护状态与核心功能可用性。具体要求见 [开源调研与复用规范](./docs/OPEN_SOURCE_RESEARCH.md)，所有 Agent 同时遵循 [AGENTS.md](./AGENTS.md)。

## 当前阶段

**M0 预研进行中（M0-0 基础与验收执行链尚未收口，M0-A 本地终端原型已可构建）**
- 冻结文档与契约：Master Plan v3.0 已落盘。
- M0-A 原型（`spikes/m0/ui-tauri`）：Tauri v2 + `xterm.js` + `portable-pty`、36B Raw Binary 帧与原子背压流控，已打包 10 MiB macOS 15+ `.app`。
- 已完成本轮项目级开源筛选与最小构建实验：[开源调研与路线比较](./docs/research/open-source-landscape-2026-12-26.md)。Termalith / Runic 源码构建通过；NimbusTerm 完整构建失败、核心自测通过。当前进入 **Termalith 真实核心旅程与改造成本验证**，验证完成后拍板“基于 Termalith 二开”或“模块复用 + HarborTerm 自研”。完整 `verify m0` 仍为 `NOT_RUN`。

## 统一入口

```bash
./tools/project doctor         # 严格只读环境检查（不写文件、不装依赖）
./tools/project test unit      # M0-A 前端构建 + Rust 单测 + TS 类型检查
./tools/project test ssh       # 隔离 OpenSSH 本地冒烟夹具
./tools/project build release  # D1 工程打包（macOS 15+ .app + 零测试桥校验）
./tools/project verify m0-0    # M0-0 门禁校验（如实输出 PASS/FAIL/INCONCLUSIVE）
```

## 核心契约索引

- [AGENTS.md](./AGENTS.md) — AI Agent 开发宪法与工程硬规则
- [PRODUCT.md](./PRODUCT.md) — 产品定位与版本路线图
- [DESIGN.md](./DESIGN.md) — 视觉与 macOS 交互基准
- [ARCHITECTURE.md](./ARCHITECTURE.md) — 系统架构与 M0–M6 总体计划
- [SECURITY.md](./SECURITY.md) — 安全模型与权限边界
- [RELEASE.md](./RELEASE.md) — 签名、公证与发布规范
- [acceptance/manifest.yaml](./acceptance/manifest.yaml) — 受保护验收清单
