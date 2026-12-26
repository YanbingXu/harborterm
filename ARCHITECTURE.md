# HarborTerm — 系统架构与 M0–M6 总体计划（ARCHITECTURE.md）

本文件冻结 HarborTerm 的总体分层架构、技术选型裁决规则、目录蓝图与 M0–M6 里程碑门禁（Master Plan v3.0，已纳入 X11 近期刚需预研）。

---

## 1. 架构核心原则

1. **Rust 持有权威状态**：React 仅负责布局、展示与用户输入采集。所有连接状态、主机信任、凭据引用、文件传输、远程编辑、进程生命周期与操作权限校验全部由 Rust 后端持有。
2. **Rust 核心与 UI 框架解耦**：`crates/core` 及领域模块严禁导入 Tauri 窗口对象或任何 GUI 生命周期类型；即便未来需要切换到 AppKit + SwiftTerm，后端核心无需重写。
3. **单一生产引擎原则**：M0 允许用极薄实验接口公平对照两种 SSH 底座，但 **M0 退出后 V1 仅冻结并维护一套生产 SSH 引擎**，严禁在 V1 维护双引擎。
4. **单 Pane 单逻辑连接（V1 简化）**：V1 每个远程 Pane 拥有独立的逻辑连接，同一 Pane 的终端与 SFTP 共享经过验证的同一条 SSH Transport；暂不实现跨标签全局连接池。

---

## 2. 总体分层架构

```text
┌────────────────────────────────────────────────────────────────┐
│                  Desktop UI (React + TS + xterm.js)            │
│   Sessions │ Tabs & Dual-Split │ Terminal Controller │ SFTP    │
│   (禁止 React State 托管终端字节流；xterm 实例独立受控管理)       │
└───────────────────────────────┬────────────────────────────────┘
                                │
        Typed Commands / Scoped Events / Raw Binary Channel
                                │
┌───────────────────────────────▼────────────────────────────────┐
│                    Tauri v2 Adapter Layer                      │
│   Explicit AppManifest Commands │ Window/Focus │ Native Menu   │
└───────────────────────────────┬────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────┐
│                   Rust Application Core                        │
│                                                                │
│  ConnectionRegistry (按连接独立 Tokio Task，禁止全局大锁)         │
│  ├── SessionSupervisor  ├── AuthStateMachine  ├── X11Manager   │
│  ├── TerminalController ├── DirectoryTracker  ├── HostTrust    │
│  └── TransferManager    └── RemoteEditManager └── CredService  │
│                                                                │
├────────────────────────────────────────────────────────────────┤
│                   Infrastructure Adapters                      │
│  SSH Provider (M0 单选冻结) │ russh-sftp Wrapper │ portable-pty │
│  SQLite (含迁移) │ macOS Keychain │ Diagnostics (脱敏)          │
└────────────────────────────────────────────────────────────────┘
```

---

## 3. 技术栈候选与 M0 冻结规则

### 3.0 开源实现调研前置（2026-12-26 用户补充）

进入后续实现前，先按 [开源调研与复用规范](./docs/OPEN_SOURCE_RESEARCH.md) 对完整远程工作站、可复用模块及现有原型进行比较，核验维护状态、许可证、macOS 适配和关键工作流的实际可行性。现有候选和原型不构成跳过检索或默认全部自研的理由。

调研应明确每个候选适合借鉴、组件复用、二次开发还是排除，并说明与 SSH/SFTP 同连接、主机信任、资源回收、IME、X11 及自动化门禁的差距。进入实现前须有可复查的路线结论；涉及本文件已冻结架构或领域/安全契约的调整，先提出方案/ADR，受保护验收阈值保持有效。

本补充调整的是后续工作的起点，不将既有实验结论升级为正式选型，也不自动扩大 V1 范围。下述候选及 M0 裁决规则继续作为当前比较与验证基线。

### 3.1 UI 框架（M0-A 后冻结）
- **首选候选**：Tauri v2 + React + TypeScript + Tailwind CSS + `xterm.js`（默认渲染器须先达标，WebGL 作为可自动降级加速路径）。必要时允许在 Rust 侧调用轻量 macOS 原生 API。
- **主要备选**：AppKit + SwiftUI + `SwiftTerm`。
- **触发切换条件（满足任一且确认为 Tauri/WKWebView 不可规避硬伤）**：
  1. 真实系统中文 IME 无法可靠组合/提交/取消；
  2. 分屏与标签切换后焦点持续错乱；
  3. 完整背压流控与渲染降级后仍无法满足最低性能门槛；
  4. 原生菜单或关键快捷键（如 `⌘C` / `Ctrl+C` / `Option`）存在无法规避冲突；
  5. 真实 macOS 应用自动化无法建立可信验证链（排除运行器授权缺失本身）。

### 3.2 SSH 底座与 X11 裁决（M0-B 后单选冻结）
两条路线在 M0-B 共享同一套结构化 SFTP 文件操作层（基于 `russh-sftp`，显式开启 `raw-string`）：

- **路线 B（`russh-first`，结构化首选候选）**：进程内 Rust `russh` + `russh-sftp` 统一管理 PTY、SFTP、单跳 `direct-tcpip` ProxyJump 及 X11 Channel。优势是状态机完全结构化、取消确定、无子进程/ASKPASS 失控；需实测多路复用背压公平性与 X11 + XQuartz 实际复杂度。
- **路线 A（`OpenSSH-first`，X11/兼容强候选）**：系统 `/usr/bin/ssh` 负责连接/认证/ProxyJump/X11 + `russh-sftp` 挂载受控 SFTP Passenger（优先 A1 强制失败 Passenger，不满足严格复用再验证 A2 `openssh-mux-client`）。优势是复刻系统 OpenSSH 兼容性与 X11 成熟度；必须通过 A01–A08 严格复用、ASKPASS 隔离与进程回收硬门禁。

**由于 X11 转发已确认为近期刚需（Linux GUI / EDA）**，M0-B 必须执行 X11 专项实测（`X01–X05`，详见 `acceptance/manifest.yaml`），并按以下**确定性裁决表**自动定稿（硬门禁优先于综合评分）：

| M0-B 实测结果 | 最终裁决 |
| :--- | :--- |
| A、B 均通过全部核心硬门禁，且 **A 在真实 X11/GUI（含 ProxyJump、输入/剪贴板/稳定性）上优势明确**，B 的 X11 实现成本或兼容性显著落后 | **选择路线 A（OpenSSH-first）** |
| A、B 均通过全部核心硬门禁与 X11 门禁，两者 X11 体验相当 | **选择路线 B（`russh-first`）** |
| A 未通过严格复用（A01/A02）或进程回收/死锁门禁（A05/A06），B 通过核心门禁 | **选择路线 B（`russh-first`）**（X11 在 B 上补齐或单独评估） |
| B 出现不可修复的多通道永久阻塞（R05）或必要认证/Agent 缺陷，A 全部通过 | **选择路线 A（OpenSSH-first）** |
| 任一方因测试环境缺失导致关键项 `BLOCKED` | **实验未完成，禁止冻结** |
| 双方均未通过 P0 安全硬门禁 | **暂停冻结，继续定向原型修复** |

---

## 4. 仓库目录蓝图

```text
mobaxterm-mac/
├── AGENTS.md                 # AI Agent 开发宪法
├── PRODUCT.md                # 产品定位与版本路线图
├── DESIGN.md                 # 视觉与 macOS 交互基准
├── ARCHITECTURE.md           # 本文档：架构与 M0–M6 计划
├── SECURITY.md               # 威胁模型与安全边界
├── RELEASE.md                # 签名、公证、DMG 与发布规范
├── LICENSE                   # Apache-2.0（M0-0 添加）
├── contracts/
│   ├── session.md            # 会话、认证、信任、X11 与错误契约
│   ├── terminal.md           # IPC 通道与终端流控契约
│   └── files.md              # SFTP 字节身份、OSC 7 与远程编辑契约
├── acceptance/
│   └── manifest.yaml         # M0–M6 机器可读验收清单与阈值
├── apps/desktop/             # 前端 React/TS + src-tauri 适配层（M1 起）
├── crates/                   # Rust 领域核心（初期允许单 crate，稳定后拆分）
├── spikes/m0/                # M0 对照实验原型（M0 结束后淘汰路线退出构建图）
├── tests/                    # fixtures / integration / faults / web / macos(wdio+xcui)
├── tools/                    # 统一命令行入口 ./tools/project
└── docs/decisions/           # M0 产出的 ADR-001 ~ ADR-008
```

---

## 5. 六层测试体系（按职责分层触发，杜绝重复建设）

| 层级 | 工具/环境 | 职责 | 触发时机 |
| :--- | :--- | :--- | :--- |
| **L1** | `cargo test` / Vitest | 状态机、解析器、纯逻辑单测 | 每次变更 |
| **L2** | Mock + 故障注入 | 延迟、断网、拒绝、乱序 ACK、异常分支 | 相关变更 |
| **L3** | 隔离的真实 OpenSSH 服务端矩阵 | 真实认证、跳板、PTY、SFTP、X11 互操作 | SSH/SFTP/X11 PR 与主线 |
| **L4** | Playwright | 前端组件、树/文件列表、响应式与视觉回归（不重复做业务 E2E） | UI 相关 PR |
| **L5** | Tauri Embedded WDIO + XCUIAutomation | 真实 macOS `.app` IPC 闭环、菜单、Finder 拖入、真实中文 IME | 主线、里程碑、夜间回归 |
| **L6** | 干净 macOS 独立环境 | 最终签名公证 DMG 安装、离线首次启动、零测试桥核验 | Release Candidate |

---

## 6. M0–M6 里程碑总体计划

```text
M0（技术、X11 与自动化可行性验证 + 最小打包签名）
 ↓  [架构冻结门禁：产出 ADR-001 ~ ADR-008]
M1（真实 SSH + SFTP 最小纵向闭环）
 ↓
M2（连接可靠性、完整认证与安全基线）
 ↓
M3（终端工作区与 macOS 精品交互）
 ↓
M4（会话树与 SFTP 完整体验）──→ Alpha 可用
 ↓
M5（远程编辑与数据完整性：条件交付）
 ↓
M6（稳定性、SBOM、签名公证与干净环境验收）──→ V1.0 发布
```

### M0 五个工作包（冻结架构前的唯一开发活动）
- **M0-0（环境与验证基础）**：Git 初始化、工具链版本锁、统一 `./tools/project` 入口、隔离 OpenSSH 测试服务端矩阵（含跳板与 PAM/X11 夹具）、证据 schema。
- **M0-A（UI 与终端原型）**：极简 Tauri + `xterm.js` + 真实本地 PTY（双标签 + 双分屏），实测中文 IME、焦点、128 MiB 连续输出、WebGL 降级与 WDIO/原生探针。
- **M0-B（SSH 双路线 + X11 专项对照）**：用相同真实服务端矩阵跑完 `B01–B24`、`X01–X05`、`P01–P13` 及 A/B 专属门禁，按裁决表单选冻结。
- **M0-C（自动化可信度验证）**：执行 `C01`（关闭本地回显的随机挑战终端闭环）、`C02`（独立服务端校验上传下载闭环）、`C03`（故意注入错误的反例测试），连续 3 次冷启动通过，消除自动化假阳性。
- **M0-D（最小分发与签名拆分门禁）**：
  - **D1（开发打包门禁，M0 必过）**：Release 构建 `.app`、本地签名、Finder 启动、确认 `e2e-test` 测试桥零残留。
  - **D2（公开发布公证门禁）**：Developer ID 签名 + 公证 + DMG 干净环境验签；外部凭据未就绪时标 `BLOCKED`，不阻断进入 M1，但禁止宣称具备无人值守公开发布能力。

### M0 退出必须产出的 ADR
`ADR-001 UI Framework`、`ADR-002 SSH Transport`、`ADR-003 SFTP Commit Policy`、`ADR-004 Terminal Flow Control`、`ADR-005 macOS Automation`、`ADR-006 Release Security`、`ADR-007 Supported Platforms`、`ADR-008 X11 & XQuartz Strategy`。

### M1–M6 核心退出条件摘要
- **M1**：Agent 全自动完成“建 Profile → 主机指纹验证 → 登录真实服务器 → 执行命令 → SFTP 浏览/上传/下载/摘要校验 → 退出并验证零残留”。
- **M2**：全认证矩阵（密码/私钥/Agent/2FA/单跳 ProxyJump）、Keychain、HostTrustStore、`~/.ssh/config` 白名单导入、睡眠恢复与代次隔离全部通过。
- **M3**：本地 Shell、多标签、双分屏、搜索、快捷键、真实中文 IME、高吞吐流控与亮/暗视觉基准全部通过。
- **M4（Alpha）**：会话树、SFTP 自动联动、10,000 目录项浏览、OSC 7 安全跟随、Finder 拖入与故障注入全绿。
- **M5（条件交付）**：受管理本地副本、显式回传、冲突检测、`CommitOutcomeUnknown` 恢复测试全绿；未达标则关闭原文件覆盖开关。
- **M6（V1.0）**：8 小时稳定性、零 P0/核心 P1、SBOM 与许可证审计、Developer ID 签名与 Apple 公证 DMG 在干净 macOS 环境验收通过。
