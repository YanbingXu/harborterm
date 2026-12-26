# HarborTerm — AI Agent 开发宪法（AGENTS.md）

本文件是 **HarborTerm**（开源 macOS SSH + SFTP 远程工作站，Apache-2.0）的最高工程执行规范。所有参与编码、测试、评审与发布的 AI Agent 必须严格遵守本文件。

---

## 1. 项目核心定位与基本约束

- **产品定位**：面向 macOS（V1 首发 Apple Silicon `arm64`，macOS 15+）的精品开源远程工作站，以 **SSH 终端 + SFTP 侧边栏强联动** 为核心工作流，并将 **X11 转发（Linux GUI / EDA）** 作为近期刚需在 M0 阶段前置验证。
- **研发模式**：人类仅在方案阶段冻结契约与外部前置条件；日常实现、测试、回归与受控发布由 AI Agent 执行。
- **核心原则**：**无法通过独立自动化验证的功能，不进入正式支持范围；无法安全完成的发布必须自动停止并保留阻塞证据。**

### 1.1 产品背景与实现前置要求（2026-12-26 用户补充）

- **产品出发点**：在 Mac 上实现用户需要的 MobaXterm 工作体验。HarborTerm 以独立品牌与实现承载会话管理、SSH 终端、联动 SFTP、文件传输及 X11/Linux GUI/EDA 场景，并适配 macOS 原生交互；V1 与 M0–M6 是分阶段交付路径。
- **先理解、先检索，再实现**：接到实现任务后，先理解背景、目标、现有约束和验收，再检索相关开源实现与社区。须评估直接参考、组件复用、基于项目二次开发和继续自研，形成有证据的路线结论后才进入对应实现。不得默认从零开始，也不得因已有原型而跳过调研。
- **候选必须核验**：正式推荐的基础必须处于当前维护阶段、核心流程实际可用，并对本任务具备明确可行性。维护历史短可以接受，不设项目年龄或维护年限门槛；重点排除荒废已久、明确停止维护或关键流程不可用的半成品。核查权威源码、实际许可证、维护/发布/问题处理记录、macOS 支持、核心能力和可复现验证；星标、README、历史印象或一次提交不足以得出采用结论。
- **如实区分证据**：搜索命中、文档宣称、静态源码确认、实际构建与功能实测分别记录；未实测的关键能力不得表述为已验证可行。网络、环境或权限不足时如实记录 NOT_RUN/BLOCKED，不能据此绕过调研直接编码。
- **保留可复查产出**：调研记录包含日期、来源链接、版本/提交、维护依据、许可证、能力差距、验证证据、采用/排除理由及对应 Milestone/验收项。已有覆盖本任务且仍有效的记录可引用，补充发生变化或缺失的部分；调研结论不代替契约变更流程或验收。
- **执行依据**：产品背景见 [PRODUCT.md](./PRODUCT.md)，具体方法与进入实现条件见 [docs/OPEN_SOURCE_RESEARCH.md](./docs/OPEN_SOURCE_RESEARCH.md)。项目级初轮检索/构建与路线建议见 [调研报告](./docs/research/open-source-landscape-2026-12-26.md)；当前下一步先补候选真实用户旅程及 Mac/X11 验证，再作采用决策并续接实现任务。

---

## 2. 两条执行链与权限隔离

项目保留 Architect / Implementer / QA / Reviewer 四个逻辑职责，但日常执行简化为**两条受权限隔离的执行链**，外加一个受保护的发布控制器：

1. **Implementation 链（Architect + Implementer）**
   - **允许**：实现业务代码、编写普通单测/集成测试、修复缺陷、更新实现说明、提出契约变更建议。
   - **禁止**：单方面降低验收阈值；删除/跳过/弱化受保护验收用例；把 `FAIL` 或 `BLOCKED` 改成 `UNSUPPORTED`；直接持有 Developer ID 签名私钥或执行未经验证的发布。
2. **Verification 链（QA + Reviewer）**
   - **职责**：基于受保护验收基线（`contracts/`、`acceptance/`）执行独立构建与验证、黑盒故障注入、核查实测证据与契约一致性。
   - **禁止**：通过修改产品代码掩盖测试失败；用实现方自述代替机器可读证据。
3. **Release Controller（受保护自动化工作流）**
   - 仅接受满足既定门禁、来源可追溯且哈希一致的构建产物执行正式签名、公证与发布。

> **受保护资产**：`contracts/`、`acceptance/`、`SECURITY.md`、`RELEASE.md` 及受信任 CI Workflow 不得由普通功能 PR 同时修改。

---

## 3. 十条不可违背的工程硬规则

1. **需求与验收绑定**：每个任务与提交必须关联明确的 Milestone（如 `M0-B`）和验收编号（如 `B12`、`P02`）。
2. **禁止越界抢跑**：未通过当前 Milestone 退出门禁前，不得提前开发后续版本功能（详见 `PRODUCT.md` 非目标清单）。
3. **禁止弄虚作假**：严禁通过删除、跳过、放宽断言或重试掩盖首次失败来换取绿色结果。
4. **禁止同源 Mock 替代真实互操作**：Mock 仅用于故障注入与可控边界测试；SSH/SFTP 互操作必须由隔离的真实 OpenSSH 服务端矩阵提供独立证据。
5. **严禁使用个人真实资产**：所有自动化测试严禁读取开发者个人 `~/.ssh/`、个人 Keychain、真实生产/办公服务器或个人 Apple 凭据。
6. **严禁通用高危 IPC**：前端不得调用任意本地 Shell 执行、任意本地文件读写或任意 Keychain 读取接口；所有高权限行为由 Rust 后端执行并做二次校验。
7. **先契约后代码**：修改 IPC 协议、SQLite Schema、SSH 引擎或安全策略前，必须先更新 `contracts/` 或新增 ADR（`docs/decisions/`）。
8. **确定性资源回收**：所有 SSH 连接、子进程、控制 Socket、PTY、临时文件与后台 Tokio Task 必须具备显式取消所有者与超时回收机制，禁止全局 `killall ssh`。
9. **严格如实标记状态**：任何未执行测试必须标记为 `NOT_RUN`；环境/权限缺失必须标记为 `BLOCKED`，绝不得伪装成 `PASS`。
10. **证据与产物强绑定**：所有交付汇报必须绑定具体 Git Commit、构建配置、脱敏日志与机器可读证据路径。

---

## 4. 统一验收状态定义（6 种状态）

| 状态 | 定义 | 是否允许通过必选门禁 |
| :--- | :--- | :---: |
| `PASS` | 已实际执行，满足全部断言且证据完整 | 是 |
| `FAIL` | 已实际执行，至少一项断言失败 | 否 |
| `NOT_RUN` | 尚未执行 | 否 |
| `BLOCKED` | 缺少测试环境、系统授权或外部凭据 | 否（D2 发行门禁不阻断研发） |
| `UNSUPPORTED` | 冻结范围明确声明不支持 | 仅限非必选/声明不支持项 |
| `INCONCLUSIVE` | 已执行，但证据不足以建立结论 | 否 |

---

## 5. 最小机器可读证据格式

每次验收执行必须产出符合以下字段的脱敏证据记录（严禁包含密码、OTP、私钥、真实远程文件内容）：

```yaml
test_id: SSH-B12
contract_revision: v3.0
source_commit: "<git-sha>"
acceptance_revision: "<git-sha>"
fixture_revision: "<git-sha>"
environment:
  os: "<macOS version>"
  arch: arm64
  ssh_version: "<openssh version>"
  build_profile: release
result: PASS
attempts: 1
metrics: {}
artifacts: []
```

---

## 6. 统一项目命令入口规范（M0-0 实现）

后续所有 Agent 必须通过统一入口 `./tools/project` 执行环境检查、测试与验收，禁止各会话自行拼凑零散命令：

```bash
./tools/project doctor              # 仅只读检查环境，不安装依赖
./tools/project bootstrap           # 按锁定版本执行已授权的环境准备
./tools/project test unit           # L1 Rust + TS 单元测试
./tools/project test integration    # L2 状态机与故障注入测试
./tools/project test ssh            # L3 隔离的真实 OpenSSH 互操作矩阵
./tools/project test ui             # L4 Playwright 组件与布局回归
./tools/project test native         # L5 WDIO Embedded + XCUIAutomation 实机测试
./tools/project verify m0           # 按 acceptance/manifest.yaml 执行 M0 门禁校验
./tools/project verify m1           # 执行 M1 门禁校验（以此类推至 m6）
./tools/project verify release      # L6 发行包签名/公证/零测试桥校验
./tools/project benchmark terminal  # 终端吞吐与延迟基准
./tools/project benchmark ssh       # SSH+SFTP 并发基准
./tools/project build release       # 生产 Release 构建（禁止包含 e2e-test feature）
./tools/project evidence collect    # 汇总脱敏验收证据
```

---

## 7. 契约索引

开工前请按需阅读以下冻结文档：
- 产品背景、范围与路线图：[PRODUCT.md](./PRODUCT.md)
- 实现前置调研与复用要求：[docs/OPEN_SOURCE_RESEARCH.md](./docs/OPEN_SOURCE_RESEARCH.md)
- 视觉与 macOS 交互基准：[DESIGN.md](./DESIGN.md)
- 系统架构与 M0–M6 计划：[ARCHITECTURE.md](./ARCHITECTURE.md)
- 安全模型与权限边界：[SECURITY.md](./SECURITY.md)
- 发布与公证规范：[RELEASE.md](./RELEASE.md)
- 领域契约：[contracts/session.md](./contracts/session.md)、[contracts/terminal.md](./contracts/terminal.md)、[contracts/files.md](./contracts/files.md)
- 机器可读验收清单：[acceptance/manifest.yaml](./acceptance/manifest.yaml)
