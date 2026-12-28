# ADR-008: X11 图形转发与 XQuartz 对接策略

- **日期**：2026-12-28
- **状态**：`BLOCKED`（协议层 `x11.rs` 已具备，等待本机安装 XQuartz 完成 `X01–X05` 实机验证）
- **关联门禁**：`X01–X05`

## 1. 决策

1. **V1 不内置 X11 Server**：macOS 侧对接本地 XQuartz（自动探测 `/opt/X11` 与 launchd `DISPLAY` 套接字）；XQuartz 缺失时明确降级提示，绝不阻断 SSH 与 SFTP。
2. **安全代理 Cookie 替换**：复用 `crates/protocol-ssh/src/x11.rs`，向远端仅发送随机生成的代理 `MIT-MAGIC-COOKIE-1`，入站 X11 通道握手时在本地替换为本机真实 Cookie，绝不向远端泄露本机真实 Cookie；会话关闭或重连时立即销毁代理 Cookie 并拒绝残留入站通道。
3. **验收与范围拆分**：`X01–X05` 实机验证（含真实 Linux GUI / EDA 程序与单跳 `ProxyJump` 下 X11 转发）作为 Phase 1 / M0-B 必选补齐项；完整的 X11 产品化设置界面按 `PRODUCT.md` 归属 V1.1/V1.2。
