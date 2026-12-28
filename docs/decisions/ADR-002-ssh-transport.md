# ADR-002: 生产 SSH Transport 底座选型（`russh` + 加固 MIT `protocol-ssh`）

- **日期**：2026-12-28（2026-12-28 独立审查后校正证据边界）
- **状态**：工程选型已采用（完整 M0-B 退出仍待剩余认证/X11/性能矩阵补齐）
- **关联门禁**：`B01–B24`、`P01–P13`、`R01–R08`、`X01–X05`

## 1. 背景与候选比较

HarborTerm 要求 SSH 终端、SFTP 侧边栏、认证弹窗与端口/X11 转发在 macOS 上具备结构化状态、严格同连接复用与确定性取消。开源调研与 M0-B 实测比较了两条路线：
- **路线 A（OpenSSH-first）**：系统 `/usr/bin/ssh` + `ControlMaster` + `SSH_ASKPASS`。存在 ControlMaster 失效退回新建连接、ASKPASS 非结构化文本提示、主进程等待 SFTP Channel 退出死锁等工程风险。
- **路线 B（`russh-first`，定向复用 MIT `protocol-ssh`）**：从 Termalith（固定提交 `43c629a726df`，MIT，`unsafe_code = "forbid"`）定向提取完全独立于 UI 的 `protocol-ssh` 核心，补齐 HarborTerm 的 `ConnectionEpoch`、不透明 `EntryId` 与安全文件提交合同。

## 2. 已实测证据与明确未覆盖边界

### 已实测通过（基于隔离 OpenSSH 9.9p2 服务端）
- `protocol-ssh` 早期隔离基线测试（`621bc2e`）：`known_hosts` `@revoked`/算法切换阻断、多轮 `kbd_interactive` 2FA 协议单测、老旧算法协商、SOCKS5/HTTP 代理、`x11.rs` 随机代理 Cookie 替换与 XQuartz launchd `DISPLAY` 解析。
- 生产 `crates/core`（`./tools/project test ssh`，提交 `3fdbb36`）：
  - `B01/B02/B03`：未知主机密钥认证前拒绝、显式信任落盘、密钥变更强制阻断（`HOST_KEY_CHANGED`）。
  - `B10/B11/B16`：单跳 `ProxyJump` 独立验证、跳板密钥变更阻断目标、不同跳板 `TrustDomain` 隔离。
  - `B12/B13/B18`：同 Transport SFTP 256 KiB 双向 SHA-256 校验 + `mkdir/rename/delete`、禁用 SFTP 5 秒内降级为 `Degraded` 且 Shell 仍可交互、错误 `epoch` 拦截。

### 尚未覆盖的 M0-B 必选项（诚实标记，不得视为已通过）
- **全认证矩阵（`B05/B06/B07/B08/B09`）**：当前隔离 `sshd` 夹具关闭了 Password/PAM/KbdInteractive，尚未完成真实服务端密码、加密私钥、Agent 与多因素联动集成实测。
- **非 UTF-8 路径与特殊文件名（`B22`）**：待升级 `russh-sftp` 启用原始字节路径能力后实测。
- **X11 真机 GUI 转发（`X03–X04`）**：`BLOCKED`（本机未安装 XQuartz）。
- **Route B 专项与长稳性能矩阵（`R01–R08`、`P01/P03–P07/P09–P13`）**：尚未在生产 `SshManager` 上跑完完整压测与 1 GiB / 60 min 稳定性验证；测试夹具亦需解除对宿主机 `$USER` `HOME` 的复用。

## 3. 决策结论

采用 **路线 B（`russh` + 加固 MIT `protocol-ssh`）** 作为 HarborTerm V1 唯一生产 SSH Transport 引擎，V1 不维护双 SSH 引擎；并按 [docs/ROADMAP.md](../ROADMAP.md) 补齐上述未覆盖矩阵以完成正式 M0-B 验收闭环。

## 4. 允许重新评估的条件

若后续安装 XQuartz 并接入真实 Linux EDA GUI 后，发现 `russh` X11 Channel 在复杂图形扩展或延迟上出现无法修复的缺陷，可启动独立评审决定是否为 X11 场景引入受控外部 OpenSSH 通道。
