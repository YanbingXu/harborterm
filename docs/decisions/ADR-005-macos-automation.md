# ADR-005: macOS 原生自动化与验证隔离策略

- **日期**：2026-12-28
- **状态**：策略冻结，自动化执行链待 Phase 1 接通（`M0-C` 当前为 `NOT_RUN`）
- **关联门禁**：`C01–C03`、`UI02`、`UI03`

## 1. 决策

1. **生产包零测试桥**：正式 Release 构建严禁包含 `e2e-test` feature 或 WebDriver 符号（已在 `./tools/project build release` 中执行二进制符号检查 `test_bridge_absent: true`）。
2. **分层自动化**：L1/L2 由 `cargo test` 覆盖，L3 由隔离 OpenSSH 9.9p2 夹具覆盖，L4/L5（UI 布局、真实中文 IME、Finder 拖放与反例故障注入 `C01–C03`）通过独立测试构建与 WDIO / XCUIAutomation 在 macOS 实机执行。
3. **当前缺口**：`./tools/project test integration/ui/native` 与 `verify m0..m6` 尚未接通，保持 `NOT_RUN`；同时现有 `ssh_interop.rs` 需进一步隔离宿主机 `$USER` `HOME` 环境。
