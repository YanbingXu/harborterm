# HarborTerm 项目级开源调研与路线比较 — 2026-12-26

## 结论与本轮完成边界

已完成本轮公开源码/社区筛选、关键实现对照，以及三个候选的最小构建实验。检索到的项目中，**Termalith 值得作为首个完整项目二次开发验证对象，MyXterm 值得作为原生 UI 对照，Runic SSH 值得作为相同技术栈的模块参考；Electerm/Tabby 提供成熟工作流与维护实践参考。** 这些是有依据的下一步建议，尚未冻结为生产基础。

本轮不能给出“某个完整项目已满足 HarborTerm 全部合同、可直接 fork 发布”的结论。当前证据是源码、构建与部分纯逻辑自测；真实 SSH/SFTP、原生 GUI/IME 和 EDA/X11 尚未由本项目独立验收。后续应先验证候选核心用户旅程，再决定完整二次开发或定向复用，之后进入对应实现。

**用户筛选标准：维护历史短可以接受；要求当前仍有人维护、核心流程实际可用，避免荒废已久或不可用的半成品。** 本报告不设年龄、星标、维护年限或 1.0 标签门槛。没有足够维护证据只表示本轮无法推荐，不据此断言项目已经荒废；构建失败也须区分工具链不匹配与项目功能不可用。

## 目标、范围和证据来源

目标是在 Mac 上实现用户需要的 MobaXterm 工作体验：会话管理、SSH 终端、联动 SFTP、文件传输与 X11/Linux GUI/EDA，并做好 macOS 快捷键、中文 IME、窗口/焦点、剪贴板与 Finder 交互。

关联 M0-0 F01/F03、M0-A UI01–UI07、M0-B B01/B03/B12/B15/B22/B23、X01–X05、P02/P07/P12、M0-C C01–C03、M0-D。调研不修改这些门禁，不把上游自测当作本项目独立验收。

- 查询包括 macOS MobaXterm alternative、SSH SFTP X11、native Swift SSH workspace、Tauri Rust SSH、候选名称与构建/许可证/已知限制；覆盖完整工作站、终端组件、SSH/SFTP、XQuartz、构建与自动化相关资料。
- 使用公开网页检索定位项目，再用 GitHub 连接器读取权威仓库元数据、实际许可证、固定提交、源码目录、发布及 Issue/PR；来源以项目仓库/官网为主。连接器仓库搜索失败后用网页检索补充发现，具体仓库资料读取成功。
- 共收录 **16 个完整产品/工作站候选与 8 个组件/基础项目**。历史名单只用于检索线索，当前维护与许可证重新核验。
- 可复查元数据与来源索引：[catalog-2026-12-26.json](./evidence/catalog-2026-12-26.json)。该文件记录创建/推送日期、默认分支、40 位提交、许可证文件 blob、发布及社区条目；日期均保留上游 UTC 值。
- 本仓基准提交：`9913f135b0b68eb45e9a0a4169ca80d666e80cde`，工作区有未提交修改。每次实验绑定当次工具源码快照；外部候选另绑定固定上游提交及下载归档哈希。

## 候选筛选结果

表中“构建”只表示本次实测；“上游宣称”不等于本项目验证。完整 SHA 见机器可读索引。

| 项目 / 本轮固定提交前缀 | 维护与许可依据 | 与目标的关系 | 本轮处理 |
| --- | --- | --- | --- |
| [Termalith](https://github.com/mehaskari/Termalith) / 43c629a726df | 12-24 代码活动及 v1.0.0 发布；实际 LICENSE 为 MIT | Tauri/React/Rust，SSH/SFTP/X11、会话与传输工作流齐全，领域 crate 与 Tauri 分离 | 构建 PASS；优先进入二次开发前核心旅程验证，覆盖/路径安全差距见下文 |
| [MyXterm](https://github.com/adramelech/MyXterm) / 4ae030277296 | 12-26 活动，12-20 v0.1.5；实际 Apache-2.0 LICENSE | Rust+GPUI 原生 GPU UI，功能直接对标 MobaXterm，含 X11 | 保留强候选；本轮构建 NOT_RUN。原生 UI、双引擎及体量需要单独评估 |
| [Runic SSH](https://github.com/marciopaiva/runic-ssh) / bf136f31e0ea | 12-24 安全依赖修复，12-22 v1.0.2；实际 MIT | Tauri/React/Rust/russh，结构化 SFTP、较完整 ADR 与模块边界 | 构建 PASS；模块参考。上游明确未实际运行 macOS，X11 未获验证 |
| [Electerm](https://github.com/electerm/electerm) / 2d3718ee37b8 | 12-26 修复活动，12-22 v6.8.6，实际 MIT | Electron/React，终端+文件面板、跳板/X11/多协议 | 完整二次开发备选及工作流参考；本轮构建 NOT_RUN，X11 Cookie 路径与合同有差距 |
| [Tabby](https://github.com/Eugeny/tabby) / 4f0654da4b95 | 12-23 PR 合并，10-07 v1.0.238，实际 MIT | Electron/Angular，终端、SSH/SFTP/X11；当前 SSH 源码使用 russh 绑定 | 连接生命周期/终端参考；本轮构建 NOT_RUN，不按旧版本 ssh2 假设选型 |
| [NimbusTerm](https://github.com/maestro-37/nimbusterm) / bca25005e206 | 12-03 Follow 修复与 v1.2.1，实际 MIT | SwiftUI/SwiftTerm/系统 OpenSSH，原生 Mac 与 MobaXterm 工作区接近 | 完整构建 FAIL；70 项核心自测 PASS。保留原生参考，不能原样作为当前底座 |
| [Termora](https://github.com/TermoraDev/termora) / f0acbb40845c | 默认 2.x 分支 09-29 修复；README 声明 AGPL-3.0/商业双许可，根目录未发现 LICENSE | Kotlin/JVM，GUI SFTP/X11/主机会话树 | 工作流参考；本轮未核全许可范围，不进入当前 Apache-2.0 代码引入路线 |
| [Netcatty](https://github.com/binaricat/Netcatty) / db75f253eaa9 | 12-26 SFTP 修复，12-20 v1.2.4；实际 GPL-3.0 LICENSE | Electron 工作站、终端和双面板传输 | 有维护；许可路线与当前目标需要另案处理，本轮不引入代码 |
| [ezTerm](https://github.com/ZerosAndOnesLLC/ezTerm) / 6f70106622df | 12-23 发布流程活动，12-02 v1.17.1；实际 GPL-3.0 LICENSE | Tauri/Rust，Windows/MobaXterm/X11 侧重 | 有维护；同上，不作为当前许可下的代码基础 |
| [MacSSH](https://github.com/SteveShi/MacSSH) / fad82675257a | 12-25 依赖升级；实际许可为自定义 MITNC-1.0，非标准 MIT | SwiftUI/Metal，终端系统 ssh 与辅助 SFTP 会话分离 | 修正旧调研的 MIT 判断；本轮不引入该自定义许可代码 |
| [Stacio](https://github.com/Fengoffer/Stacio) / 8f6831d387c6 | 12-17 活动；实际非商业 source-available 许可，限制分发 | Swift/AppKit+Rust，原生工作站 | 有维护但不符合当前开放分发目标，不进入代码基础候选 |
| [WindTerm](https://github.com/kingToolbox/WindTerm) / a8336c1d1e3d | README 明确只开放部分源码；元数据最后推送 2025-03-11 | 功能接近，但不具备已核验的完整可构建源码基础 | 不作为完整开源二次开发底座；不把免费二进制当作完整开源 |
| [term.it](https://github.com/telenc/term.it) / a340728865bd | 实际 MIT；07-10 更新检查提交，此后本轮未取得新维护依据 | Swift/SwiftTerm 原生 SSH/SFTP | 待补维护与可用性证据；不因年龄排除，也不凭 README 推荐采用 |
| [FluXterm](https://github.com/alesloa/FluXterm) / 73643992ad1c | 实际 MIT；所取 HEAD 是 06-30 initial commit | Tauri/Rust，MobaXterm 风格，README 明确无 X11 | 尚无足够持续维护/实际可用证据，不列首选；未运行，不能断言不可用 |
| [Retoom](https://github.com/teotll/Retoom) / 47f7d58eedf6 | 实际 MIT；所取 HEAD 为 05-21 关闭 updater | Tauri/React/russh，SSH/SFTP/S3 | 与现有栈接近，但当前维护证据不足；暂不列首选 |
| [TermLab / conch](https://github.com/an0nn30/conch) / 813e809d9382 | 实际 Apache-2.0；09-08 编辑器/LSP 合并 | Rust/Tauri，SSH、文件、插件与编辑器 | 可继续观察；范围偏大，本轮无更近维护或运行证据，不列首选 |

Termora 的 `/releases/latest` 返回较老的稳定版 1.0.17，但完整发布列表另有 `2.0.0-beta.16`（2026-03-24），不能以 latest 一项判定其停止维护。MacSSH 的当前实际 LICENSE 与历史 MIT 印象不同；Stacio 的可见源码也不能直接当作符合本项目目标的标准开源许可。上述是本次工程引入筛选，不是完整依赖/分发许可审计。

## 关键源码对照

### Termalith：覆盖接近，存在明确适配工作

固定源码：[protocol-ssh/session.rs](https://github.com/mehaskari/Termalith/blob/43c629a726df285d16d00226d673436e685a76f5/crates/protocol-ssh/src/session.rs)、[sftp.rs](https://github.com/mehaskari/Termalith/blob/43c629a726df285d16d00226d673436e685a76f5/crates/protocol-ssh/src/sftp.rs)、[x11.rs](https://github.com/mehaskari/Termalith/blob/43c629a726df285d16d00226d673436e685a76f5/crates/protocol-ssh/src/x11.rs)。

- session.rs 的 `sftp()`（739 行附近）从现有 handle 打开 subsystem channel，是值得验证的同 Transport 设计；还需黑盒核验断线竞态、MaxSessions、代次与目标隔离。
- x11.rs 已有随机代理 Cookie、认证包校验与替换，并处理 macOS launchd DISPLAY 路径。本次三个纯逻辑测试通过；尚未证明关闭后通道撤销、Trusted/Untrusted、ProxyJump 或真实 EDA GUI 满足 X01–X05。
- sftp.rs 的 RemoteEntry.name 为 String，依赖未显式启用 raw-string。无法直接满足 `contracts/files.md` 的原始路径字节身份。
- upload() 在替换时先删除远端旧文件再 rename（286 行附近），源码注释也承认非原子。该路径不能原样用于本项目的安全覆盖/远程编辑流程；必须禁用或重做并故障注入验证。
- `apps/desktop/src-tauri/build.rs` 已显式生成命令权限，但命令面覆盖大量 V1 非目标。采用时要收紧支持面并重新验证 IPC、测试桥和发布配置，不能因有权限清单就认为已经合规。

因此，Termalith 的价值是可工作的功能骨架与可拆分模块；二次开发仍需完成路径身份、文件提交、代次/资源回收及独立验证适配。

### Runic SSH：同栈可构建，SFTP 与平台支持边界清楚

固定源码：[connection.rs](https://github.com/marciopaiva/runic-ssh/blob/bf136f31e0eac9d96d936b90c5f9f0a676d8e726/src-tauri/src/ssh/connection.rs)、[sftp/session.rs](https://github.com/marciopaiva/runic-ssh/blob/bf136f31e0eac9d96d936b90c5f9f0a676d8e726/src-tauri/src/sftp/session.rs)、[安装实测表](https://github.com/marciopaiva/runic-ssh/blob/bf136f31e0eac9d96d936b90c5f9f0a676d8e726/docs/installing.md)。

open_sftp() 从既有连接开 channel，可参考其模块边界；SFTP Entry 仍是 String，upload 仅显式 flush，没有本合同要求的明确 close 确认。Cargo 依赖未启用 raw-string。本轮未取得其 X11 实现证据。上游安装表明确 macOS 从未实际打开，不能把其 CI 的 DMG 当作 macOS 可用性证明。本次本机源码构建补充了可编译证据，GUI/IME/Keychain 仍未验证。

### NimbusTerm：原生参考价值与合同差距并存

固定源码：[SSHCommandBuilder.swift](https://github.com/maestro-37/nimbusterm/blob/bca25005e206c5af52ce95dcd5467cc019a0e9d7/Sources/NimbusCore/SSHCommandBuilder.swift)、[SFTPMetaSession.swift](https://github.com/maestro-37/nimbusterm/blob/bca25005e206c5af52ce95dcd5467cc019a0e9d7/Sources/NimbusTerm/Services/SFTPMetaSession.swift)。

SFTP 使用 `ControlMaster=auto` 和 accept-new；这不能证明 Master 消失时必败且不产生第二次登录。文件列表与 prompt 依赖命令文本解析，对换行/非 UTF-8 文件名的支持也不符合当前合同。原生布局、分屏、OSC 7 和终端整合可参考，但 SSH/SFTP 实现不能原样替换当前计划。

完整 Release 构建在 SwiftTerm PowerlineRenderer.swift:386 的 Array 与 DropFirstSequence 相加处失败。实测编译器为 Apple Swift 6.2.4；README 声明 Swift 6.4。结论是该固定源码在本机工具链未通过，而不是断言它在上游声明环境同样不可用。未修改其源码或升级工具链掩盖失败。

### Electerm / Tabby / MyXterm 的具体参考范围

- Electerm 的 [session-sftp.js](https://github.com/electerm/electerm/blob/2d3718ee37b8039db5145c4777d4c53091c4d153/src/app/server/session-sftp.js) 从终端已持有的 client 开 subsystem，可参考身份/生命周期检查。其 [x11.js](https://github.com/electerm/electerm/blob/2d3718ee37b8039db5145c4777d4c53091c4d153/src/app/server/x11.js) 从本机 xauth 读取 Cookie，session-ssh.js 将该值交给 X11 请求；这条代码路径不符合本项目“随机代理 Cookie，不暴露真实 Cookie”的 X02 合同，不能原样复用。
- Tabby 的 [ssh.ts](https://github.com/Eugeny/tabby/blob/4f0654da4b95ed5b68a34abd09e15d268535c82d/tabby-ssh/src/session/ssh.ts) 在既有连接打开 SFTP，并生成随机 X11 Cookie；所查 x11.ts 主要是 socket 连接，需要继续追踪绑定层才能确认完整校验/替换路径，不能仅凭随机 Cookie 就判断 X02 通过。
- MyXterm 的 [X11 模块](https://github.com/adramelech/MyXterm/blob/4ae030277296fa2d3ed02090131745000357dce0/crates/ssh/src/x11/mod.rs) 明确设计了代理 Cookie、通道限制、生命周期与 xauth 处理，且 [Cargo.toml](https://github.com/adramelech/MyXterm/blob/4ae030277296fa2d3ed02090131745000357dce0/Cargo.toml) 包含自带 russh 背压补丁。它值得深入验证；本轮没有编译或运行，不能把注释、上游发布说明中的 macOS/XQuartz 测试描述当作本项目 PASS。其 GPUI UI、双引擎、共享连接策略也需要与当前架构明确取舍。

## 社区与维护活动抽查

| 原始条目 | 本轮读到的事实 | 对本项目的意义 |
| --- | --- | --- |
| [Tabby PR #11720](https://github.com/Eugeny/tabby/pull/11720) | 2026-10-06 关闭，修复关闭标签后 WebGL 光标定时器持有终端造成泄漏；发布说明纳入修复 | 终端回收要测实际引用/定时器，不仅验证调用 dispose |
| [Electerm #5061](https://github.com/electerm/electerm/issues/5061) | 2026-12-20 关闭，侧栏菜单调整；条目仍注明运行界面视觉核验待做 | 当前有人处理改进，但已关闭条目不等于所有运行验证已完成 |
| [MyXterm #335](https://github.com/adramelech/MyXterm/issues/335) | 6 条评论，2026-12-20 关闭；来自用户对端口转发/密码登录的实际反馈 | 功能由真实使用反馈推动，可进一步查其闭环验证 |
| [XQuartz #515](https://github.com/XQuartz/XQuartz/issues/515) | 2026-11-28 关闭，讨论旧 XEmacs 与版本兼容；不据关闭状态推断所有 GUI 已兼容 | EDA/旧 GUI 应针对实际程序验证，不能只测 xclock |

没有向维护者发送消息或新建 Issue。本轮仅阅读公开社区材料。

## 可复用基础组件

| 基础 | 维护/许可核验 | 适合承担的职责与边界 |
| --- | --- | --- |
| [Tauri](https://github.com/tauri-apps/tauri) | 12-25 代码活动，实际 MIT/Apache 许可文件 | 当前 UI 适配层候选，已有本地原型；仍需真机 IME、焦点、自动化、最小权限 |
| [xterm.js](https://github.com/xtermjs/xterm.js) | 12-07 GPU 重启修复，实际 MIT | 终端模拟/渲染；不提供 SSH、SFTP 身份、安全背压或本项目生命周期 |
| [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) | 12-24 resize 修复，实际 MIT | 原生 UI 备选；NimbusTerm 固定依赖本机编译失败，选型需先校准可构建版本组合 |
| [russh](https://github.com/Eugeny/russh) | 12-22 v0.67.1 提交，实际 Apache-2.0 LICENSE.txt | Rust SSH 候选，X11/认证/通道 API 需要 M0-B 真实矩阵证明，不能以库存在推定全部可用 |
| [russh-sftp](https://github.com/AspectUnk/russh-sftp) | 12-08 v4.0.0 提交，实际 Apache-2.0；Cargo 明确存在 raw-string | 结构化 SFTP；当前最新 API 与候选用的 2.x/3.x 不同，必须锁定并验证适配，不自动升级 |
| [OpenSSH portable](https://github.com/openssh/openssh-portable) | 12-26 代码活动；实际 LICENCE 说明多种宽松许可组成 | 系统 OpenSSH 路线；本机版本 9.9p2，与上游 HEAD 不等同；严格复用/ASKPASS/回收仍需自有门禁 |
| [WezTerm / portable-pty](https://github.com/wezterm/wezterm) | 12-23 代码活动，实际 MIT；字体另有许可 | PTY/终端实现参考；只使用对应组件，不将完整终端当作 SSH+SFTP 工作站 |
| [XQuartz](https://www.xquartz.org/) / [xorg-server](https://github.com/XQuartz/xorg-server) | 官网 2.8.7 于 12-07 发布，12-24 server 活动；官网说明多组件许可 | 外部 X Server，不在本阶段重新实现或直接打包。当前本机 doctor 检测缺失 |

这些只是本次职责与许可初筛；采用具体版本后仍需检查完整依赖、资源及分发声明，不能把根许可证表替代 M6 审计。

## 本机实测与证据

环境：macOS 15.7.4 arm64、Xcode 26.3、Apple Swift 6.2.4、Node 26.13.1、Rust 1.101.0。Runic 使用其 pnpm 11.22.0，Termalith 使用其 pnpm 12.16.1，锁定依赖且关闭 npm 安装脚本。为使用已有工具链，Rust 实验与上游 Runic 1.95.0 / Termalith 1.99.1 有差异；这里只证明当前环境构建，不宣称复现上游原始工具链。

| 实验 | 结果 | 范围与原始证据目录 |
| --- | --- | --- |
| NimbusTerm 固定归档获取 | PASS | `.artifacts/runs/20261226T043644Z-research-fetch-nimbusterm-9913f135/` |
| Runic SSH 固定归档获取 | PASS | `.artifacts/runs/20261226T043646Z-research-fetch-runic-ssh-9913f135/` |
| NimbusTerm 完整 Release 构建 | FAIL | `.artifacts/runs/20261226T043800Z-research-build-nimbusterm-9913f135/`；首败保留，后续两个步骤 NOT_RUN |
| Runic 类型检查/前端/Rust dev 构建 | PASS | `.artifacts/runs/20261226T043852Z-research-build-runic-ssh-9913f135/` |
| Termalith 固定归档获取 | PASS | `.artifacts/runs/20261226T044104Z-research-fetch-termalith-9913f135/` |
| Termalith 类型检查/前端/Rust dev 构建 | PASS | `.artifacts/runs/20261226T044123Z-research-build-termalith-9913f135/` |
| Termalith X11 纯逻辑自测 | PASS，3/3 | `.artifacts/runs/20261226T044347Z-research-test-termalith-9913f135/`；仅显示解析、模拟 Cookie 包替换/拒绝，28 项其他测试未选中 |
| NimbusTerm 核心纯逻辑自测 | PASS，70 checks | `.artifacts/runs/20261226T044348Z-research-test-nimbusterm-9913f135/`；独立诊断，不改变完整构建 FAIL |

每个目录包含 schema 字段的 evidence.json、工具源码快照和日志。归档获取的 PASS 只证明已获取固定源码，不表示功能通过。[汇总证据及产物 SHA-256](./evidence/validation-results-2026-12-26.json) 保存了全部原始记录与日志/归档哈希，并已核对构建后二进制与记录匹配。

- Runic dev 可执行文件 SHA-256：`f366991b23a116f0f5d1f97b4b337df1541495b9f855b75278e9003bd5856b14`。
- Termalith dev 可执行文件 SHA-256：`fa78a167d57921a838508148baa835f5bdf9da4996285546bcccbfc37d24952c`。
- 此处没有产出经验证的独立 Release .app/DMG，没有启动候选 GUI，没有连接 SSH/SFTP 或访问个人 Keychain，没有安装 XQuartz/新系统编译器，也没有正式 fork 或引入上游代码到产品。
- 构建使用项目内 HOME/缓存/临时目录并去除 SSH agent/用户 Git 配置，但并非 OS 文件系统隔离。不能将其说成已证明所有编译器、SwiftPM 插件或 Rust build.rs 从未读取个人资产；需要更强隔离时应使用无个人主目录挂载的 Runner。

真实 SSH/SFTP 与中文 IME：NOT_RUN。X11/EDA 实测：BLOCKED（本机缺 XQuartz，且未建立隔离 Linux GUI 目标）。上述缺口阻止采用冻结，不妨碍保留有维护、有实际源码/构建基础的候选。

## 路线比较与建议

| 路线 | 主要收益 | 主要适配成本 | 本轮建议 |
| --- | --- | --- | --- |
| 完整项目二次开发：Termalith | 与现有 Rust 核心分层接近，工作站功能覆盖高，本机可构建 | raw-string/Entry 身份、文件提交策略、Epoch 与取消、支持面收敛、独立验收及 Mac 精品体验 | 首个验证对象；核心旅程与安全门禁通过后再提交采用 ADR |
| 完整项目二次开发：MyXterm | 原生 GPU UI、完整工具工作流、X11 代码和背压补丁可研究 | GPUI 与当前 Tauri 计划差异、双引擎/共享连接取舍、大工作区维护与依赖审计 | 原生路线强备选；先做独立源码构建与核心旅程验证 |
| 完整项目二次开发：Electerm/Tabby | 持续维护与大量已实现工作流，适合对标体验 | Electron/框架转换、严格合同与 X11 适配、功能面和依赖收敛 | 保留备选及成熟参考；不因技术栈不同直接排除 |
| 组件复用：当前原型 + 候选模块 + 成熟库 | 保持已有合同与工程边界，逐块验证，减少不相关功能 | 仍需自行实现工作站整合和可靠性，不能低估总量 | Termalith 适配代价过高时的保守路线；用差距实测决定，不默认全部自研 |
| 继续现有原型独立补齐全部功能 | 可控制所有边界 | 当前只到本地 PTY，后续 SSH/SFTP/X11/GUI 验证工作仍大 | 作为成本基线比较，尚无证据支持将它直接当作最优路线 |

建议下一步完成以下可审查任务，均留在 M0：

1. **候选最小用户旅程**：优先 Termalith；隔离真实 OpenSSH 目标，完成主机确认/变更阻断、关闭本地回显的命令挑战、SFTP 上传下载独立摘要、关闭零残留，绑定 B01/B03/B12/B15/C01/C02/P07。
2. **已知差距验证**：用非 UTF-8 文件名、断线/取消、MaxSessions、错误代次、覆盖故障注入测清实际差距；对先删后 rename 路径先形成修订方案，再决定定向复用或 fork 适配，不能降低现有验收。
3. **Mac/X11 实机**：隔离 Runner 上准备 XQuartz 与 Linux GUI 目标，测真实 IME/焦点及实际 EDA 程序的输入、剪贴板、延迟、单跳和退出撤销。权限/目标未就绪保持 BLOCKED。
4. **形成采用决策**：根据上述结果比较完整二开与组件复用的实际改造量，产出拟采用方案/ADR；如涉及已冻结契约或架构调整，走既有变更流程。资料、上游声明和本轮构建不能代替这一步。

目前可审查的方向建议已经形成；正式 fork、架构替换与生产引擎选择尚未执行。原有代码和既有失败/回归证据保留，后续实现从这份差距与验证清单衔接。
