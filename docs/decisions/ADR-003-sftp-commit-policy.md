# ADR-003: SFTP 文件提交、路径身份与升级策略

- **日期**：2026-12-28
- **状态**：已冻结（V1.0–M1 生效，M5 条件交付前复核）
- **关联契约**：`contracts/files.md`

## 1. 背景

定向复用的上游 `protocol-ssh`（基于 `russh-sftp 3.0.1`）存在两项与 `contracts/files.md` 的差距：
1. 原 `upload()` 在覆盖已存在文件时执行“先 `remove_file` 再 `rename`”，断线时可能丢失远端原件；
2. `russh-sftp 3.0.1` 未提供 `raw-string` 非 UTF-8 路径特性与 `posix-rename@openssh.com` 扩展封装。

## 2. 决策

1. **立即禁止非原子先删后 rename**：已在 `sftp.rs` 移除破坏性删除逻辑；对已存在目标的 `overwrite=true` 返回 `SshError::AtomicReplaceUnsupported`，确保原件零丢失。
2. **明确 `CommitOutcomeUnknown`**：`rename` 阶段遇到非 SFTP `Status` 错误（超时/IO/断链）时返回 `CommitOutcomeUnknown`，保留临时文件状态供上层核查，绝不静默报成功或直接覆盖重试。
3. **前端隔离不透明 `EntryId`**：通过 `RemoteEntryTable` 将 UI 展示名与后端路径身份分离，避免前端直接拼接远端路径。
4. **分阶段升级 `russh-sftp 4.x`**：M1–M3 保持 `russh-sftp 3.0.1` 锁定缓存以保证离线可重复构建；M4/M5 前升级至 `russh-sftp 4.x` 并启用 `raw-string` 与 `posix-rename` 扩展，完成 `B22` 非 UTF-8 原始字节路径与 M5 条件远程编辑验收。
