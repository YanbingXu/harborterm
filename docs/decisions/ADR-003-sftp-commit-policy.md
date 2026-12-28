# ADR-003: SFTP 文件提交、路径身份与升级策略

- **日期**：2026-12-28（2026-12-28 独立审查后修订 B22 时序与 M5 禁用条件）
- **状态**：已生效（M5 远程覆盖当前保持禁用；`B22` 升级提前至 M2 前置）
- **关联契约**：`contracts/files.md`、`acceptance/manifest.yaml`

## 1. 背景

定向复用的上游 `protocol-ssh`（锁定 `russh-sftp 3.0.1`）存在两项与 `contracts/files.md` 的差距：
1. 原 `upload()` 与 `replace_file()` 在覆盖已存在文件时未使用服务端原子替换扩展（`posix-rename@openssh.com`），断线时存在原件缺失或静默覆盖风险；
2. `russh-sftp 3.0.1` 未提供 `raw-string` 非 UTF-8 原始字节路径特性与 `posix-rename@openssh.com` 扩展协商封装。

## 2. 决策

1. **严格禁止非原子原地覆盖**：`sftp.rs` 中的 `upload(overwrite=true)` 与 `replace_file()` 均显式返回 `SshError::AtomicReplaceUnsupported`，绝不执行“先删后重命名”或“两步普通 rename 覆盖”，确保远端原件零丢失。
2. **当前阶段禁用 M5 远程原文件覆盖入口**：生产应用仅暴露安全下载（`⬇`），不暴露原文件覆盖回传按钮；待满足以下全部条件后，方可在 `remote_edit_explicit_overwrite` 条件开关下启用 M5：
   - 协商并实测真 `posix-rename@openssh.com` 原子替换；
   - 提交前执行远端摘要与元数据复检（诚实保留检查到原子替换之间的剩余窗口说明）；
   - 完整持久化 `CommitOutcomeUnknown` 恢复记录（保留 `target`、`staged_temp`、连接身份与摘要），关闭 Pane 时绝不误删未确认提交的本地副本；
   - 通过 `manifest.yaml` 全部 M5 断链/冲突故障注入门禁。
3. **拆分 `B22` 升级时序（不与可选 M5 绑定）**：`B22`（非 UTF-8 原始字节文件名）属于核心文件身份安全（M2 必选门禁），须在 **Phase 2（M2 收口前）** 按 [docs/OPEN_SOURCE_RESEARCH.md](../OPEN_SOURCE_RESEARCH.md) 核验目标 `russh-sftp` 版本与 API 兼容性后完成升级，而非推迟到可选的 M5。
4. **不透明 `EntryId` 与列表代次保护**：前端不直接拼接远端路径；后端 `sftp_list` 需补充列表 generation/快照保护，防止并发乱序清空当前可见目录项的 `EntryId` 映射。
