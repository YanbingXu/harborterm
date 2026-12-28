# ADR-001: 桌面端 UI 框架选型（Tauri v2 + React + xterm.js）

- **日期**：2026-12-28
- **状态**：已采用（M0-A 原型与生产 `.app` 已构建；完整 IME 与视觉回归待 Phase 1/2 实机补齐）
- **关联门禁**：`UI01–UI07`

## 1. 决策

采用 **Tauri v2（WKWebView + Rust Core）+ React 19 + `xterm.js`（默认 DOM/Canvas + 可选 WebGL 降级）** 构建 HarborTerm macOS 桌面应用。

## 2. 依据与边界

- **原生集成与体积**：产出标准 macOS 15+ Apple Silicon `.app`（~19 MiB）与 `.dmg`（~8.2 MiB），具备原生菜单栏、Overlay 标题栏、原生文件对话框与拖放事件。
- **权限隔离**：启用 `withGlobalTauri: false`、严格 CSP，高权限行为全部由 Rust 后端执行并校验。
- **未覆盖项（诚实保留）**：真实系统中文拼音 IME（`UI02`）、WKWebView 实机端到端渲染吞吐与 p95 回显延迟（`P01`）以及浅/深色视觉回归仍为 `NOT_RUN`。
