# ADR-006: 发布安全、凭据边界与本地文件授权策略

- **日期**：2026-12-28
- **状态**：持续加固中（核心边界已落地，残余项见 `docs/ROADMAP.md`）
- **关联契约**：`SECURITY.md`、`RELEASE.md`

## 1. 决策

1. **后端权威凭据绑定**：SSH 连接目标与认证方式严格由 Rust 后端按 `profile_id` 从 SQLite 派生，禁止前端混传任意主机地址复用 Keychain 秘密；Profile 任何认证身份字段变更（含导入路径）必须强制撤销旧 Keychain 秘密并阻断复用。
2. **后端一次性文件授权句柄（`LocalFileGrant`）**：SFTP 上传/下载/Finder 拖拽均不接受前端任意本地路径字符串，仅接受后端原生对话框或原生窗口拖放事件颁发的一次性限用途 `grant_id`（后续进一步补齐窗口/代次/TTL 绑定）。
3. **命令白名单与发布隔离**：需在 `apps/desktop/src-tauri/build.rs` 显式配置 `AppManifest::commands` 对齐 `SECURITY.md`；正式公开发布须经受保护 Release Controller 执行 Developer ID 签名、公证、Staple 与 DMG 哈希绑定（当前无证书，D2 为 `BLOCKED`）。
