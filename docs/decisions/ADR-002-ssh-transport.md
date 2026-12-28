# ADR-002: 生产 SSH Transport 底座选型（`russh` + 加固 MIT `protocol-ssh`）

- **日期**：2026-12-28
- **状态**：M0-B 核心矩阵验证通过后冻结（X11 真机 GUI 保留后续核验）
- **关联门禁**：`B01–B24`、`P02`、`P08`、`X01–X05`

## 1. 背景与候选比较

HarborTerm 要求 SSH 终端、SFTP 侧边栏、认证弹窗与端口/X11 转发在 macOS 上具备结构化状态、严格同连接复用与确定性取消。开源调研与 M0-B 实测比较了两条路线：
- **路线 A（OpenSSH-first）**：系统 `/usr/bin/ssh` + `ControlMaster` + `SSH_ASKPASS`。存在 ControlMaster 失效退回新建连接、ASKPASS 非结构化文本提示、主进程等待 SFTP Channel 退出死锁等工程风险。
- **路线 B（`russh-first`，定向复用 MIT `protocol-ssh`）**：从 Termalith（固定提交 `43c629a726df`，MIT，`unsafe_code = "forbid"`）定向提取完全独立于 UI 的 `protocol-ssh` 核心，补齐 HarborTerm 的 `ConnectionEpoch`、不透明 `EntryId` 与安全文件提交合同。

## 2. 实测证据（基于隔离真实 OpenSSH 9.9p2 服务端）

- `protocol-ssh` 自有单测与协议测试：**38/38 PASS**（含 `known_hosts` `@revoked`/算法切换阻断、多轮 `kbd_interactive` 2FA、老旧算法协商、SOCKS5/HTTP 代理、`x11.rs` 随机代理 Cookie 替换与 XQuartz launchd `DISPLAY` 解析）。
- `harborterm-m0b` 真实 OpenSSH 9.9p2 互操作实测：
  - `B01`/`B02`/`B03`：未知主机密钥认证前拒绝、显式信任记忆、密钥变更强制阻断（`HostKeyChanged`）。
  - `B10`/`B11`：单跳 `ProxyJump`（`direct-tcpip`）跳板与目标独立验证；跳板密钥变更阻断目标连接。
  - `B12`/`B13`/`B15`/`B18`：同 Transport SFTP 1 MiB 双向 SHA-256 一致、禁用 SFTP 降级为 `Degraded`、关闭后零隐式重连、`ConnectionEpoch` 旧代次拦截。
  - `P02` & `P08`：并发上传同时交互延迟及连续连接/断开回收验证。

## 3. 决策结论

正式冻结 **路线 B（`russh` + 加固 MIT `protocol-ssh`）** 作为 HarborTerm V1 唯一生产 SSH Transport 引擎，V1 不维护双 SSH 引擎。

## 4. 允许重新评估的条件

若后续安装 XQuartz 并接入真实 Linux EDA GUI 后，发现 `russh` X11 Channel 在复杂图形扩展或延迟上出现无法修复的缺陷，可启动独立评审决定是否为 X11 场景引入受控外部 OpenSSH 通道。
