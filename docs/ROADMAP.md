# HarborTerm 修订版阶段迭代路线图（Roadmap）

- **最后更新**：2026-12-30
- **对齐提交**：`6220100`（已推送至 `origin/main`）
- **修订依据**：经两轮独立只读审查（Codex `gpt-6.1-sol` 与 `gpt-6.3-astra` H01–H15）复核后，严格对齐 [AGENTS.md](../AGENTS.md)（禁止越界抢跑、先契约后代码）、[PRODUCT.md](../PRODUCT.md)、[SECURITY.md](../SECURITY.md) 与 [acceptance/manifest.yaml](../acceptance/manifest.yaml)。

> **重要原则**：以下四阶段是对 `M0–M6` 的工作组织方式，**绝不替代或放宽** [acceptance/manifest.yaml](../acceptance/manifest.yaml) 中的任何必选门禁。

---

## 一、独立复核残余 P0 / P1 清单与收口状态

1. **残余 P0：Keychain 撤销与完整认证身份绑定** — **✅ 已清零**
   - `crates/core/src/keychain.rs` 已将 Keychain account 密码学绑定到完整认证身份指纹 `profile:<id>:<sha256_16(host|port|username|auth_method|key_path|jump_profile_id)>`，并保留密码末尾有效换行符；
   - `upsert_profile` 与 `import_ssh_config` 已统一经由 `upsert_profile_with_keychain_policy`，任一身份字段变化时强制撤销旧秘密且撤销失败阻断写入。
2. **残余 P1：后端 SFTP 列表快照代次保护** — **✅ 已加固**
   - `ssh_manager.rs` 已改为有界多代 `EntryId` 快照队列（保留最近 4 代），乱序 `sftp_list` 不再清空可见目录项映射。
3. **残余 P1：OSC 7 严格对齐 `contracts/files.md`** — **✅ 已加固**
   - 收紧空 host（仅限回环）与 FQDN 校验，不匹配或目录不可读时自动暂停 `follow` 态，要求用户显式恢复。
4. **残余 P1：传输与关闭预算闭环** — **✅ 已加固（H05 / H06 / H07 / H10）**
   - 上传/下载改为协作式取消（避免外层 `select!` drop 跳过临时文件清理或误报终态），进度事件绑定 `epoch` 与终态 `outcome`；
   - 远端 Shell 退出、手动关闭与应用退出统一收口到幂等 `teardown_pane_session`（`close_all` 并发回收，5s 总上限）；
   - `PtyManager` 与 `SshManager` 共享全应用唯一 16 MiB 流控预算；SSH keepalive 设为 `5s × 3`；新增 `cancel_ssh_connect` 支持连接/挑战阶段即时取消。
5. **残余 P1 / P0 安全加固（Codex H01–H15）** — **✅ 核心代码已加固，独立隔离矩阵待补**
   - ✅ `H01`：移除 keyboard-interactive 按提示文本自动复用密码；
   - ✅ `H02`：移除 `onData` 被动采集与 V1 跨窗格广播，改为本地 zsh 无侵入 `preexec` + 远端 opt-in `OSC 633` + 内存隔离 + 填入控制字符防注入；
   - ✅ `H03`：Host Key 信任库不可读一律 Fail-Closed 返回 `TRUST_STORE_UNAVAILABLE`；
   - ✅ `H04` / `H08` / `H09` / `H11` / `H12` / `H13` / `H14` / `H15`：锁定 M5 原件覆盖、停用改写字节流的日志着色、SFTP 全局并发上限 2 且下载防静默覆盖、防碰撞 `~/.ssh/config` 导入与 Agent `partial_success` 保护、分离填入与执行动作、修复 `verify`/`build release` 诚实门禁与去重含 scoped 包的离线 SBOM；
   - ⏳ 真实隔离 OpenSSH 矩阵（PAM / Agent / 黑洞网络 / 100 轮断连）与 `B22` 非 UTF-8 原始字节路径贯穿仍待后续阶段补齐。

---

## 二、修订后的四阶段执行计划

| 阶段 | 对应里程碑 | 核心交付内容 | 退出条件 |
| :--- | :---: | :--- | :--- |
| **Phase 1：残余修复与验证底座收口** | **M0 收口** | 清零上述残余 P0/P1；接通 `manifest.yaml` 驱动的 `./tools/project verify`；补齐 `F01–F03`、`C01–C03`（原生 UI 自动化反例校验）、中文 IME 与 `X01–X05`（安装 XQuartz 后实测）；维护完整 `ADR-001 ~ ADR-008` | 可审计的 `M0_ENGINEERING_READY`（仅 `D2` 凭据缺失可标 `BLOCKED`） |
| **Phase 2：V1 核心能力闭环** | **M1–M4** | 全认证矩阵（Password / 加密私钥 / Agent / PAM / 2FA）与 Keychain 实测、休眠恢复、外观设置（字体/字号/配色/跟随系统）持久化、`B22` 非 UTF-8 原始路径升级、10k 目录性能、传输队列与逐项取消、Finder 拖放与 OSC 7 回归 | 依次通过 `M1`、`M2`、`M3`、`M4` |
| **Phase 3：条件远程编辑（受控开关）** | **M5（条件）** | 验证并接入真 `posix-rename@openssh.com`、提交前远端摘要复检、受管本地副本 + 外部编辑器、持久化 `CommitOutcomeUnknown` 恢复状态机与断链/冲突故障注入 | 仅当 `manifest.yaml` 中 `M5 required_to_enable` 全绿时开启条件开关；否则保持关闭 |
| **Phase 4：V1.0 发行工程** | **M6** | 8 小时连续稳定性压测（`P13`）、SBOM / Apache-2.0 依赖许可证审计 / 安全公告扫描、生产包隔离检查、Developer ID 签名 + 公证 + Staple + 干净 macOS quarantine 安装验收与最终 DMG 哈希绑定 | `M6` 全绿，经受保护 Release Controller 发布 |

---

## 三、竞品短板功能与 V1 范围边界处置（禁止越界抢跑）

| 功能项 | 当前归属与处置 | 前置要求 |
| :--- | :--- | :--- |
| **字体 / 字号 / 主题 / 跟随系统设置** | **保留，归 Phase 2（M3）** | 属于 V1 既定体验项（见 `PRODUCT.md` / `DESIGN.md`） |
| **X11 图形转发** | **拆分**：`X01–X05` 实测归 **Phase 1（M0 前置）**；完整 GUI 产品化归 **V1.1/V1.2** | 需本机安装 XQuartz 与真实 Linux GUI 目标 |
| **SFTP `raw-string`（`B22`）升级** | **提前至 Phase 2（M2）**，不与可选 M5 绑定 | 按 `OPEN_SOURCE_RESEARCH.md` 核验目标 `russh-sftp` 版本与 API |
| **广播输入（Broadcast Input / MultiExec）** | **⏸ V1 已按 H02 禁用（延至后续版本）** | 防止向非目标窗格泄漏无回显密码/OTP；后续须先完成契约与隔离评审 |
| **历史命令与常用片段（History & Snippets）** | **✅ 已按 Shell Integration 安全架构落地（`6220100`）** | 本地 `zsh` 无侵入 `preexec` + 远端 opt-in `OSC 633`，内存会话隔离、零被动按键采集、单击防注入填入 + `▶` 独立执行 |
| **SSH `-L` 本地端口转发（Tunneling）** | **✅ 已于 Beta 提前落地（`db2e418`）** | 仅绑定回环 `127.0.0.1`，会话关闭通过 `CancellationToken` 自动回收 |
| **远程 Linux 资源监控与 `⌘K` 命令面板** | **✅ 已于 Beta 提前落地（`db2e418`）** | 独立只读 SSH 通道每 4s 采样 `/proc` 与 `df`，非 Linux 静默隐藏 |
| **会话日志录制（Session Logging）** | **暂缓，需先走正式契约变更** | 当前 `contracts/session.md` 禁止持久化终端输入/输出全文，必须先完成受保护契约与 `SECURITY.md` 评审 |
| **JSON Profile 导出 / 导入** | **作为待批准增量** | 需先冻结字段白名单、schema version、ID 冲突与跳板引用事务规则，严禁导出/导入信任记录或秘密 |
