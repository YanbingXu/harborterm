# HarborTerm — 安全模型与权限边界（SECURITY.md）

HarborTerm 是处理 SSH 凭据、远端服务器身份与文件修改的高敏感桌面客户端。本文件冻结不可妥协的安全边界。

---

## 1. 威胁模型（核心防护目标）

1. **中间人攻击（MITM）与错误主机操作**：防止连接至密钥已变更的主机、防止跳板机/目标机身份混淆、防止同名内网主机交叉污染。
2. **远端恶意输出劫持本机（Terminal Injection）**：防止恶意远端服务器通过 OSC 7、OSC 52、超链接、异常文件名或认证提示文本诱导客户端写错服务器、窃取 Keychain 或执行本地命令。
3. **WebView 提权与供应链风险**：防止前端 XSS / 过宽 Tauri IPC 能力导致任意本地文件读写或任意 Shell 执行。
4. **凭据泄漏**：确保密码、私钥口令、OTP 绝不落盘到普通日志、SQLite、崩溃报告、测试证据或前端持久化状态。
5. **自动化与 CI 投毒**：防止不可信外部 PR 或普通开发 Agent 获取自托管 GUI Runner、Apple 签名私钥或修改受保护验收基线。

---

## 2. 主机信任规则（HostTrustStore）

Rust 后端必须实现独立的 `HostTrustStore`，区分 6 种状态：
- `Unknown`：仅允许在此状态弹窗请用户核对指纹并显式信任；确认前严禁发送任何用户认证信息。
- `Trusted`：静默通过。
- `Changed`：**强制阻断连接，禁止任何终端与文件操作**；UI 严禁提供“一键忽略并覆盖”的普通按钮。
- `Revoked`：强制阻断。
- `StoreUnavailable`：信任数据库损坏或不可读时**立即停止认证**，绝不降级为 `Unknown`。
- `UnsupportedCertificate`：遇到 V1 未完整支持的 CA/证书语义时明确报错并停止。

**信任域身份**：`TrustDomain + CanonicalHost + Port + AcceptedHostKeys`。跳板机与目标机必须分别校验；经过不同跳板的同名内网主机属于不同 `TrustDomain`；不允许通过切换公钥算法绕过已有记录；rekey 阶段同样必须校验证书/密钥一致性。

---

## 3. 凭据与认证安全

- **Keychain 访问边界**：密码与私钥口令仅在用户明确勾选保存后存入 macOS Keychain；前端**绝不允许**存在读取任意 Keychain 项的通用 IPC。
- **不保存项**：OTP、终端完整输入/输出历史、认证交互原文、私钥明文副本默认绝不持久化。
- **禁止基于服务端文本自动释放秘密**：服务端发送的 Keyboard-interactive 提示文本属于不可信输入，绝不可用来自动匹配或释放 Keychain 密码。
- **SSH Agent 策略**：本地 Agent 认证与 **Agent Forwarding** 彻底分离；**Agent Forwarding 默认关闭**；普通 ProxyJump 在本地完成目标签名，无需开启 Agent Forwarding。
- **零算法静默降级**：绝不自动降低加密/KEX 算法强度重试老旧服务器。

---

## 4. `~/.ssh/config` 导入安全边界

`~/.ssh/config` 只能视为**不可信数据文件**，导入器的唯一职责是按**严格白名单**提取非执行类元数据并生成 HarborTerm Profile（严禁对未经信任的配置直接执行 `ssh -G`）：

- **允许导入**：明确别名的 `Host`、`HostName`、`User`、`Port`、`IdentityFile`（仅保留路径引用）、`IdentitiesOnly`、单跳显式 `ProxyJump`、受限范围的 `ServerAliveInterval` / `ServerAliveCountMax`。
- **明确禁止执行/忽略并报告**：`Match exec`、`ProxyCommand`、`KnownHostsCommand`、`LocalCommand`、`Include`（V1 不展开）、`RemoteCommand`、`IdentityAgent`、`PKCS11Provider`、`SecurityKeyProvider` 及任意端口转发配置。

---

## 5. Tauri IPC 与 WebView 最小权限

1. **显式命令白名单**：生产配置明确声明启用的 Capability 文件，并通过 `AppManifest::commands` 显式约束可调用命令清单；Rust 侧对每次调用校验窗口来源、连接归属与 `ConnectionEpoch`。
2. **禁止通用高危接口**：严禁注册 `execute_shell(cmd)`、`read_any_file(path)`、`write_any_file(path, bytes)`、`read_secret(key)` 等通用 IPC；仅暴露业务受限命令（如 `connect_profile`、`send_terminal_input`、`begin_transfer`、`answer_challenge`、`cancel_transfer`）。
3. **严格 CSP 与转义**：生产版仅加载本地打包资源，禁止加载任意远程网页；远端文件名、窗口标题、终端控制序列严禁作为原始 HTML 注入 DOM；遵循 `xterm.js` 安全指南限制 OSC 52 剪贴板与超链接行为。
4. **文件授权最小化**：本地文件访问仅限用户通过系统 Open/Save 对话框或 Finder 拖放显式授予的路径，以及应用自管的受限临时工作目录。

---

## 6. X11 转发安全约束（适用 M0-B 预研及后续实现）

- 仅在用户为特定会话显式开启 X11 转发时启用，默认关闭。
- 必须使用随机生成的代理 `MIT-MAGIC-COOKIE-1`（遵循 RFC 4254 §6.3），在本地转发前校验并替换初始认证数据，严禁将本机真实 `xauth` Cookie 直接暴露给远端。
- 区分非可信（`Untrusted`）与可信（`Trusted`）转发；拒绝未授权或已关闭会话的入站 X11 Channel。

---

## 7. 安全漏洞报告

正式开源后，安全漏洞应通过 GitHub Security Advisories 私密上报，避免在公开 Issue 中披露未修复的凭据或 RCE 漏洞。
