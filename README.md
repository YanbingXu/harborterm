# HarborTerm

> 面向 macOS（Apple Silicon `arm64`，macOS 15+）的开源 SSH 终端 + SFTP 侧边栏强联动远程工作站（Apache-2.0）。

## 当前阶段

**M0-0（环境与验证基础）** — 已冻结 Master Plan v3.0 契约、安全模型与验收基线，正在搭建统一命令入口与隔离 OpenSSH 测试夹具。

## 统一入口

```bash
./tools/project doctor         # 只读环境检查，产出机器可读诊断
./tools/project verify m0-0    # 验证 M0-0 门禁（隔离 sshd 夹具与证据生成）
```

## 核心契约索引

- [AGENTS.md](./AGENTS.md) — AI Agent 开发宪法与工程硬规则
- [PRODUCT.md](./PRODUCT.md) — 产品定位与版本路线图
- [DESIGN.md](./DESIGN.md) — 视觉与 macOS 交互基准
- [ARCHITECTURE.md](./ARCHITECTURE.md) — 系统架构与 M0–M6 总体计划
- [SECURITY.md](./SECURITY.md) — 安全模型与权限边界
- [RELEASE.md](./RELEASE.md) — 签名、公证与发布规范
- [acceptance/manifest.yaml](./acceptance/manifest.yaml) — 受保护验收清单
