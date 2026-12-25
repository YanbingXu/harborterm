# 领域契约：SFTP 字节身份、OSC 7 与远程编辑（contracts/files.md）

本契约冻结 SFTP 文件操作层封装、非 UTF-8 文件名字节身份、OSC 7 目录跟随安全边界，以及远程文件编辑的三级安全合同。

---

## 1. 应用级 `TransferService` 封装（修复 `russh-sftp` 暗坑）

业务代码严禁直接散落调用底层 `russh-sftp` API，必须统一经过 `TransferService` 封装，强制落地以下规则：

1. **显式开启 `raw-string`**：禁止使用默认的非 UTF-8 有损转换。
2. **流式分块读写**：禁止对大文件调用高层整文件 `read()`；大目录（如 10,000 项）必须支持分批加载与虚拟列表渲染。
3. **显式并发与请求预算**：因 `RawSession` 内部发送队列无界，应用层必须施加有界并发（M0 初始值：单会话 SFTP 在途请求 `4–8`，单文件并发 `1`，全局同时传输任务 `2`）。
4. **整操作 Deadline**：为每次文件操作设置端到端超时，不能仅依赖单包写入后计时。
5. **显式等待关闭确认**：严禁依赖 `File::drop` 静默丢弃远端关闭错误，上传完成后必须显式 `flush` + `close` 并检查服务端返回码。
6. **诚实汇报能力**：若服务端不支持 `fsync` 扩展，严禁将返回结果表述为“已落盘持久化”；若不支持 `posix-rename@openssh.com` 返回 `Ok(false)`，严禁当作替换成功。

---

## 2. 路径字节身份合同（`RemoteEntry`）

远端 Linux 文件名可能包含非 UTF-8 原始字节、换行符或特殊字符；macOS 本地文件系统可能大小写不敏感且涉及 Unicode NFD/NFC 规范化差异。

```text
RemoteEntry {
  entry_id: EntryId,           // 不透明操作 ID，前端仅持此 ID 发起操作
  remote_path_bytes: Vec<u8>,  // 仅保留在 Rust 后端，作为唯一真实操作身份
  display_name: String,        // 前端转义展示名（非 UTF-8 使用可辨识转义）
  attributes: FileAttributes,
  kind: "file" | "dir" | "symlink" | "other",
}
```

- 相同展示名但原始字节不同的两项必须通过 `entry_id` 精确区分；
- 下载到本地前检测 macOS 本地大小写与 Unicode 规范化冲突，提示用户确认，绝不静默覆盖；
- 上传任务启动时即冻结 `(ConnectionId, ConnectionEpoch, target_dir_bytes)`；传输期间用户切标签、执行 `cd` 或收到新 OSC 7，**绝不改变进行中上传的目标**。

---

## 3. OSC 7 目录跟随安全合同

OSC 7 来自远端终端字节流，任何远端程序（含嵌套 `ssh`、`docker exec`、`tmux`、恶意脚本）均可伪造，因此**只能作为导航提示，绝不授予任何文件操作权限**：

```text
收到 OSC 7
  → 受限解析（校验 URI、长度、非法控制字符）
  → 核对所属 (PaneId, ConnectionId, ConnectionEpoch)
  → 校验主机名与当前连接已知别名一致（发现嵌套/不一致则暂停跟随）
  → 检查用户是否处于手动浏览暂停态
  → 通过当前已验证 SFTP Session 探测目录可读性
  → 更新文件面板导航（失败则保留原目录并标注“跟随暂停”）
```

### 严禁事项
- 严禁根据 OSC 7 自动新建 SSH 连接、切换 Profile、执行本地命令或触发任何文件写入；
- V1 严禁自动修改远端 `.bashrc`/`.zshrc`、禁止正则猜 Prompt、禁止向交互终端注入 `pwd`；
- **铁律**：**允许跟随失败，绝不允许跟错服务器。** 手动路径输入与一键定位永久可用作兜底。

---

## 4. 远程文件编辑三级安全合同（M5 条件交付）

因标准 SFTP（含 `posix-rename@openssh.com`）不具备条件版本比较（Compare-And-Swap），**原子 rename 只能防半写入，不能消除“检查版本 → 替换”窗口内的并发覆盖**。因此冻结以下三级模型：

| 级别 | 行为 | 归属 |
| :--- | :--- | :--- |
| **L1：下载编辑** | 下载到应用受管私有工作目录，记录原始内容哈希与元数据，用本地编辑器打开 | V1.0（若 M5 启用） |
| **L2：回传为新文件** | 排他创建或经确认的不覆盖提交策略，绝不触碰原文件 | V1.0（若 M5 启用） |
| **L3：显式覆盖原文件** | 用户主动点击回传 → 核对连接身份/代次与远端摘要 → 已知冲突则阻断 → 上传至同目录随机排他临时文件 → 校验并关闭 → 在明确提示剩余并发竞争窗口前提下提交替换 | **M5 条件交付**（未达标则 V1.0 关闭此开关） |
| **自动监听覆盖** | 需独立并发与恢复安全评审，默认关闭 | V1.1+ |

### 状态机与 `CommitOutcomeUnknown`
```text
Preparing → CheckingSource → CreatingTempFile → Transferring → Flushing
  → ClosingRemoteHandle → Verifying → CheckingConflict → CommitRequested → Committed

异常分支：Cancelled | Failed | Conflict | CommitOutcomeUnknown | CleanupPending
```
- **关键规则**：若发送 `rename` 后回复到达前断网，必须进入 **`CommitOutcomeUnknown`**，严禁报告成功、严禁直接重试覆盖、严禁删除本地副本；恢复连接后必须重新检查目标文件与临时文件状态由用户决策。
- 严禁使用“先删除旧文件再重命名”作为不支持 `posix-rename` 时的通用回退。
- 外部编辑器修改监测需兼容“写临时文件再替换”的原子保存模式，并对本地敏感工作副本建立退出清理与未上传提醒机制。
