# ADR-003: SFTP 文件提交、路径身份与升级策略

- **日期**：2026-12-28（2026-12-28 独立审查后修订 B22 时序与 M5 禁用条件）
- **状态**：已生效（M5 远程覆盖当前保持禁用；`B22` 升级提前至 M2 前置）
- **关联契约**：`contracts/files.md`、`acceptance/manifest.yaml`

## 1. 背景

定向复用的上游 `protocol-ssh`（锁定 `russh-sftp 3.0.1`）存在两项与 `contracts/files.md` 的差距：
1. 原 `upload()` 与 `replace_file()` 在覆盖已存在文件时未使用服务端原子替换扩展（`posix-rename@openssh.com`），断线时存在原件缺失或静默覆盖风险；
2. `russh-sftp 3.0.1` 未提供 `raw-string` 非 UTF-8 原始字节路径特性与 `posix-rename@openssh.com` 扩展协商封装。

## 2. 决策与当前演进状态

1. **已升级 `russh-sftp 4.0.0` 并启用真 `posix-rename@openssh.com` 原子覆盖协商**：`sftp.rs` 的 `upload(overwrite=true)` 仅在远端 SFTP 服务端协商支持 `posix-rename@openssh.com` v1 时执行真 POSIX 原子替换；若服务端不支持，立即清理临时文件并返回 `SshError::AtomicReplaceUnsupported`（原件零丢失）；传输异常返回 `CommitOutcomeUnknown`。
2. **M5 原文件编辑入口仍保持条件禁用**：尽管底层 `posix-rename` 已在真实 OpenSSH 9.9p2 上实测通过，M5 仍需完成提交前远端摘要复检、持久化 `CommitOutcomeUnknown` 恢复状态机与完整断链/冲突故障注入后，方可在 `remote_edit_explicit_overwrite` 条件开关下启用。
3. **`B22` 路径支持进展**：已实测验证空格/中文/Emoji 文件名在 `russh-sftp 4.0.0` 上的端到端上传/列出；非 UTF-8 原始字节路径（`russh-sftp` `raw-string` feature）将在后续 M2 收口中完成 API 适配与实测。
4. **不透明 `EntryId` 与多代快照保护**：前端不直接拼接远端路径；后端 `sftp_list` 已采用有界 4 代快照防乱序清空 `EntryId`。
