# 领域契约：会话、认证、X11 与错误（contracts/session.md）

本契约冻结 HarborTerm 的运行时身份体系、连接状态机、结构化认证协议、X11 边界、持久化范围与稳定错误码。

---

## 1. 运行时身份体系（8 个不可混用 ID）

| 身份 ID | 作用域与语义 | 硬约束 |
| :--- | :--- | :--- |
| `ProfileId` | 持久化会话配置 | 绝不可兼任实时连接身份；同一 Profile 可同时打开多个独立终端 |
| `ConnectionId` | 一次逻辑连接（V1 与单个远程 Pane 1:1 绑定） | 隔离不同标签/分屏的连接生命周期 |
| `ConnectionEpoch` | 每次重新建立底层 SSH Transport 时严格单调递增 | **所有异步事件与写操作必须校验 Epoch，旧代次结果直接丢弃** |
| `PaneId` | 前端终端窗格实例 | 路由用户输入与焦点 |
| `TransferId` | 单次 SFTP 上传或下载任务 | 冻结起始时的 `(ConnectionId, ConnectionEpoch, target_path_bytes)` |
| `EditSessionId` | 单次远程文件编辑会话 | 绑定原始摘要、元数据与连接身份 |
| `ChallengeId` | 一次性认证挑战 ID | 防止多标签并发认证或重连后凭据串窗 |
| `StreamGeneration` | 前端终端视图重绑时的流代次 | 防止 React StrictMode/视图重建后的乱序或旧 ACK |

---

## 2. 连接生命周期状态机（`ConnectionState`）

```text
Created
  → Resolving
  → Connecting
  → VerifyingHost      (必须先过 HostTrustStore，确认前绝不进入认证)
  → Authenticating     (密码 / 私钥 / Agent / Keyboard-interactive / 单跳 ProxyJump)
  → OpeningSession     (开启 PTY；按策略开启 SFTP 及可选 X11)
  → Ready              (PTY + SFTP 就绪)
    ├── Degraded       (SSH 终端可用，但 SFTP 不可用或 MaxSessions=1，明确降级)
    └── Closing → Closed
  (任意阶段均可转入 Closing / Closed / Failed)
```

### 强制规则
- 仅 `Ready` / `Degraded` 且匹配当前 `ConnectionEpoch` 的连接可接收终端写入；仅 `Ready` 且匹配 `ConnectionEpoch` 可接收 SFTP 写操作。
- 重连后 `ConnectionEpoch` 递增，**绝不自动恢复旧代次的未完成写入或文件覆盖**。
- `Closing` 必须幂等，遵循严格清理顺序：`拒绝新操作 → 取消文件任务 → 关闭 SFTP → 关闭 PTY/X11 → 关闭 Transport/Master → 回收子进程与 Socket → Closed`（带统一 deadline）。
- Rust 内部通过 `ConnectionRegistry` 按连接独立持有 Tokio Task；**严禁持有全局锁执行网络 I/O 或等待用户输入**。

---

## 3. 结构化认证契约（`AuthChallenge`）

遵循 RFC 4252 / RFC 4256，支持多轮、单轮多提示、零提示、按提示控制 `echo` 及部分成功（`PartialSuccess`）后的多因素串联：

```text
AuthChallenge {
  challenge_id: ChallengeId,
  connection_id: ConnectionId,
  epoch: ConnectionEpoch,
  hop_id: "jump" | "target",
  method: "host_key" | "password" | "passphrase" | "keyboard_interactive",
  round: u32,
  instruction: String,
  prompts: Vec<{ prompt_id: String, text: String, echo: bool }>,
  deadline_ms: u64,
}
```

- 前端响应必须携带一次性 `challenge_id`，超时或连接取消后立即失效。
- 严禁缓存 OTP、严禁自动重试错误密码、严禁多窗口共享全局密码输入态。
- 若 M0-B 最终选择路线 A（OpenSSH-first），须严格遵循 `ARCHITECTURE.md` 与 `SECURITY.md`：后台 SFTP 永不弹窗认证，禁止通过命令行参数/环境变量/明文临时文件传递秘密。

---

## 4. 严格复用与单跳 ProxyJump 契约

- **严格复用铁律**：同一 Pane 的 SFTP 自动联动**必须复用当前已验证的 SSH Transport**，严禁在连接断开瞬间隐式建立第二条 SSH 登录或触发二次认证（对应门禁 `B12`、`B15`、`A01`）。
- **单跳 ProxyJump**：跳板机与目标机分别执行主机指纹校验与认证；外层跳板断开时内层目标连接、PTY 与 SFTP 必须全部失效并回收。

---

## 5. X11 转发契约（M0-B 预研冻结边界）

- **能力探测**：连接前检测本地 XQuartz 与 `DISPLAY` 可用性；缺失时明确上报 `X11_SERVER_UNAVAILABLE`，不影响 SSH 终端与 SFTP 使用。
- **生命周期绑定**：X11 转发通道必须绑定到当前 `(ConnectionId, ConnectionEpoch)`；会话关闭或重连时立即销毁本地代理 Cookie 并拒绝残留 X11 入站连接。
- **ProxyJump 兼容**：单跳场景下 X11 转发链路须通过跳板直达目标，不得泄露本地 `DISPLAY` 权限给跳板无关会话。

---

## 6. 稳定错误码合同

前端严禁通过正则解析 Rust 或 OpenSSH 原始报错文本驱动逻辑，统一消费以下结构化错误：

```text
AppError {
  code: ErrorCode,
  stage: "resolve" | "connect" | "host_verify" | "auth" | "session" | "sftp" | "x11" | "storage",
  connection_id: Option<ConnectionId>,
  epoch: Option<ConnectionEpoch>,
  retryable: bool,
  safe_message: String,     // 已脱敏，可直接展示给用户
  diagnostic_id: String,    // 关联脱敏诊断日志
}
```

冻结核心 `ErrorCode`：
- `HOST_KEY_UNKNOWN`、`HOST_KEY_CHANGED`、`TRUST_STORE_UNAVAILABLE`、`UNSUPPORTED_HOST_CERT`
- `AUTH_CANCELLED`、`AUTH_REJECTED`、`AUTH_TIMEOUT`
- `JUMP_CONNECTION_FAILED`、`CHANNEL_OPEN_FAILED`、`MAX_SESSIONS_EXCEEDED`
- `SFTP_UNAVAILABLE`、`X11_SERVER_UNAVAILABLE`、`X11_FORWARD_FAILED`
- `STALE_CONNECTION_EPOCH`、`TRANSFER_CANCELLED`、`TRANSFER_CONFLICT`、`COMMIT_OUTCOME_UNKNOWN`

---

## 7. 持久化边界

- **SQLite（从 M1 起带版本迁移与失败保护）**：Profile、分组、收藏与排序、非敏感连接参数、界面设置、Host Trust 记录、非敏感传输恢复元数据。
- **macOS Keychain**：仅保存用户显式授权的密码与私钥口令引用。
- **严禁持久化**：OTP、终端输入/输出全文、认证原文、私钥副本、未经授权的远端文件内容。
