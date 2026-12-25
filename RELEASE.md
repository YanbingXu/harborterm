# HarborTerm — 发布、签名与公证规范（RELEASE.md）

本文件定义 HarborTerm 的开源合规、macOS 独立分发（Developer ID + Notarized DMG）流程、M0-D 拆分门禁以及无人值守发布的现实边界。

---

## 1. 分发定位与开源合规

- **开源协议**：Apache-2.0（根目录必须包含 `LICENSE` 与 `NOTICE`）。
- **分发渠道**：GitHub Releases 提供签名并公证的 `.dmg`（V1 首发 `arm64`，最低支持 macOS 15）。V1 不进入 Mac App Store。
- **依赖审计（M6 硬门禁）**：每次发布必须自动生成第三方依赖许可证清单与 **SBOM（Software Bill of Materials）**，并执行 `cargo audit` / npm 依赖安全公告扫描；禁止引入与 Apache-2.0 不兼容的强传染性许可依赖。

---

## 2. 测试代码与生产包物理隔离

- 嵌入式 WebDriver（`tauri-plugin-webdriver`）、测试 IPC 桥、Mock 后端与测试夹具必须放在显式、非默认的 Cargo feature **`e2e-test`** 中。
- 严禁依赖 `cfg(debug_assertions)` 或环境变量在生产包中动态开关测试服务。
- 生产构建命令 `./tools/project build release` 必须校验最终 `.app`：
  1. 依赖树与二进制符号中不包含 `e2e-test` / WebDriver 插件；
  2. 即使设置测试环境变量也不会监听任何测试端口；
  3. 不包含任何测试密钥、测试服务器配置或直接绕过认证/主机信任的入口。

---

## 3. M0-D 拆分门禁：D1（工程）vs D2（发行）

为避免外部 Apple 开发者账号/证书尚未就绪时卡死技术预研，M0-D 明确拆分为两道独立门禁：

### D1：开发打包门禁（M0 技术退出的硬门禁）
- Release 模式成功生成标准 `.app` Bundle；
- 本地签名与结构完整性校验通过；
- 不依赖开发机源码目录，可从 Finder 独立启动；
- 如路线 A 包含辅助程序（如受控 ASKPASS helper），其打包路径与权限正确；
- 生产包零测试桥、无多余 Entitlements。

### D2：公开发布公证门禁（正式对外发布硬门禁）
- 具备有效 Apple Developer Program 身份、`Developer ID Application` 证书与固定 Bundle Identifier（例如 `org.harborterm.app`）；
- 签名私钥与公证凭据安全托管在受保护的 Release Runner / CI Secret 中，**严禁暴露给普通开发 Agent**；
- 启用 Hardened Runtime，完整执行签名 → 打包 DMG → 签名 DMG → Apple 公证 → Staple 票据 → 干净 macOS（带隔离属性 `com.apple.quarantine`）安装与离线首次启动验收。
- **状态规则**：D2 因外部凭据未就绪处于 `BLOCKED` 时，允许继续 M1–M5 研发，但**严禁宣称具备公开发布能力**。

---

## 4. 正式发行流水线（Release Controller）

```text
Build Release (无 e2e-test)
  → Sign Nested Executables / Helpers
  → Sign .app (Hardened Runtime)
  → Verify App Signature (codesign --verify --deep --strict)
  → Create .dmg
  → Sign .dmg
  → Notarize Final .dmg (notarytool submit --wait)
  → Staple Ticket (stapler staple)
  → Validate Ticket (stapler validate + spctl -a -vv)
  → Clean macOS Quarantine Install & Offline Launch Test
  → Record SHA-256 & Provenance
  → Publish Exact Verified Artifact to GitHub Releases
```

> **铁律**：严禁在验收完成后重新打包一个未经验证的新 `.dmg` 直接发布；最终发布的 `.dmg` 哈希必须与 L6 验收证据中的哈希完全一致。

---

## 5. V1.0 发布硬门禁与回滚

| 门禁项 | 要求 |
| :--- | :--- |
| P0 缺陷 / 未解决核心 P1 缺陷 | 0 / 0 |
| `acceptance/manifest.yaml` 必选验收 | 全部 `PASS` |
| 生产包测试桥残留 | 0 |
| 8 小时稳定性与 100 次连接循环回归 | `PASS` |
| 签名、公证、Staple 与干净环境安装 | 全部 `PASS` |
| SBOM、开源许可证清单、安全公告扫描 | 完整且无未处置高危漏洞 |

- **回滚策略**：若公开发布后发现 P0 安全或数据损坏缺陷，立即将对应 GitHub Release 标记为撤回/废弃（保留审计记录），发布安全通告（见 `SECURITY.md`），并在受保护流水线构建修复版本。

---

## 6. 无人值守发布的现实边界

在预先授权且基础设施（GUI Runner、Apple 凭据、CI Secret）有效的前提下，日常开发、测试、回归、打包与受控发布可全自动运行。遇到以下外部事件时，自动化流水线必须**安全停止并输出 `BLOCKED` 证据**，等待人工处置：
- Apple 开发者协议更新、账号重新认证或证书过期/吊销；
- macOS 大版本升级导致系统自动化权限（Automation Mode / 隐私授权）被重置；
- 发布平台安全审查或凭据失效。
