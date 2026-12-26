# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

## 当前阶段

**M0 预研收口中（M0-0 证据链加固 + M0-A 原型已可真机运行）**
- 冻结文档与契约：Master Plan v3.0 已落盘。
- M0-A 原型（`spikes/m0/ui-tauri`）：Tauri v2 + `xterm.js` + `portable-pty`、36B Raw Binary 帧与原子背压流控，已打包 10 MiB macOS 15+ `.app`。
- 下一步：接入 M0-C（WDIO Embedded + XCUIAutomation）完成真机 GUI/IME 闭环，以及 M0-B（`russh` vs `OpenSSH` + X11 专项对照）。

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
