# HarborTerm — 产品规格与版本路线图（PRODUCT.md）

- **产品名称**：HarborTerm（独立原创开源品牌，不使用 MobaXterm 官方商标与专有素材）
- **开源协议**：Apache-2.0（发布前须完成全部第三方依赖许可证审计）
- **目标平台**：macOS 专用；V1.0 首发 **Apple Silicon (`arm64`) + macOS 15+**
- **分发方式**：GitHub Releases + Developer ID 签名与 Apple 公证的独立 `.dmg`（V1 不进入 Mac App Store）
- **目标语言**：简体中文、英文
- **遥测策略**：默认关闭（Zero-telemetry by default）

---

## 1. 产品核心定位

打造一款**以 SSH 终端与 SFTP 侧边栏强协同为核心、具备真正 macOS 原生精品体验、并针对 Linux GUI / EDA 远端 X11 场景前置验证**的开源远程工作站客户端。

### 核心黄金用户旅程（V1.0 必须做到极致稳定）

```text
启动 HarborTerm
  → 快速搜索 / 从左侧会话树选择服务器
  → 首次连接核验主机指纹（已变更则强阻断）
  → 完成认证（密码 / 私钥 / SSH Agent / Keyboard-interactive / 单跳 ProxyJump）
  → 直接在低延迟终端中工作（支持中文 IME、vim/tmux/less）
  → 左侧 SFTP 文件浏览器自动联动到同一已验证连接
  → 浏览目录（OSC 7 辅助跟随 + 手动定位）、Finder 拖入上传、下载、进度与取消
  → 切换不同服务器标签/分屏时，终端与 SFTP 严格同步切换，绝不串服务器
```

---

## 2. X11 转发（Linux GUI / EDA）决策定位

用户已明确 **X11 转发为近期刚需**（用于远端 Linux GUI / EDA 工具弹窗显示到 macOS）：

- **M0 阶段**：必须在 `M0-B` 中加入 **X11 + XQuartz 专项可行性预研**（涵盖 XQuartz 启动与 `DISPLAY`、`xauth` 代理 Cookie、单跳 ProxyJump + X11、中文输入/剪贴板、真实远端 GUI 交互延迟，而不止于 `xclock`）。
- **底座影响**：M0-B 预研结果将直接参与 SSH 底座（`russh-first` vs `OpenSSH-first`）的最终裁决（详见 `ARCHITECTURE.md`）。
- **交付节奏**：X11 正式产品化界面按 M0 结论决定归属 **V1.1（若底座原生支持且验证稳定）或 V1.2**；不以未经完整验证的 X11 阻塞 V1.0 核心 SSH+SFTP 闭环，但底座架构从 M0 起就必须兼容 X11 刚需。

---

## 3. 版本范围冻结

### V1.0（精品 MVP — 必须交付）
1. **会话管理**：左侧树形目录、分组、收藏、实时搜索、SQLite 持久化、`~/.ssh/config` 白名单安全导入（附忽略项报告）。
2. **SSH 与本地终端**：
   - 本地 Shell（`zsh` / `bash` / `fish`）。
   - SSH 认证：密码、加密/非加密私钥、SSH Agent、Keyboard-interactive（多轮/2FA）、单跳 `ProxyJump`。
   - 主机指纹首次确认、已知主机密钥变更强制阻断、连接超时与取消、手动重连、睡眠唤醒后状态检查、SSH 成功但 SFTP 不可用时的明确降级。
3. **终端工作区**：
   - 多标签页、单级水平/垂直分屏、终端历史输出搜索、字体/字号/配色方案、亮/暗外观。
   - 多行粘贴风险提示、选中即复制（可配置）、Option 作为 Meta 可配置、`vim`/`tmux`/`less`/`top` 全屏程序兼容、CJK 宽字符与真实中文 IME 支持。
4. **SSH + SFTP 强联动**：
   - 自动关联当前终端所属的已验证连接，展示目标主机/用户/路径/跟随状态。
   - 文件浏览、路径栏直输、前进/后退/上级/刷新、隐藏文件开关、复制远程路径。
   - 上传、下载、Finder 拖入上传、传输队列、进度展示、取消与同名冲突确认。
   - 目录跟随：OSC 7 辅助跟随 + 可选 Shell Integration + 手动定位兜底。
5. **macOS 原生精品融合**：原生菜单栏、macOS 标准快捷键、Keychain 安全托管凭据（需用户明确勾选保存）、Developer ID 签名与公证 DMG。

### V1.0 条件交付（受门禁控制，未达标则关闭开关不阻塞发版）
- **外部编辑器打开 + 显式手动回传原文件**（M5 故障注入未达标则 V1.0 仅保留“下载到本地编辑 + 另存为新文件”）。
- **WebGL 终端渲染加速**（默认渲染器必须先达标；WebGL 作为可自动降级的加速项）。

### V1.0 明确非目标（NON-GOALS，严禁 AI Agent 提前实现）
- 远程文件无感自动覆盖回传。
- MobaXterm `.mxtsessions` 文件导入。
- 终端关键字正则高亮。
- MultiExec（多会话广播输入）。
- 任意嵌套分屏树编辑与跨窗口拖拽。
- 跨所有标签的全局 SSH 连接池。
- 多跳复杂认证链路。
- RDP / VNC / Telnet / Serial 协议。
- 云端配置同步与内置自动更新框架。
- Intel (`x86_64`) 架构兼容与 Mac App Store 上架。

---

## 4. 后续迭代路线图

| 版本 | 规划能力 | 说明 |
| :--- | :--- | :--- |
| **V1.1** | X11 + XQuartz 转发集成（视 M0 预研结论）、`.mxtsessions` 元数据导入、终端关键字正则高亮、MobaXterm 快捷键兼容模式、远程编辑体验完善 | `.mxtsessions` 首版仅导入非敏感元数据；自动回传需独立安全评审后方可开启 |
| **V1.2** | MultiExec（带认证输入隔离保护）、任意嵌套分屏、多跳 SSH 链路、连接模板 | MultiExec 必须与密码/2FA 输入强隔离，防止向其他机器广播凭据 |
| **V2.0** | 可视化 SSH 隧道（Local / Remote / Dynamic SOCKS5）、Snippets（快捷命令片段） | 隧道状态可视化与独立生命周期管理 |
| **V2.1** | 远端轻量状态栏（CPU/内存/磁盘/负载，可开关）、Macros（宏录制）、Serial 串口支持 | 满足运维与嵌入式调试需求 |
| **V2.2** | 配置加密同步（Git / iCloud / WebDAV）、备份与恢复 | 不同步明文凭据 |
| **V3.x** | RDP / VNC（插件化或外部协议栈）、内置轻量网络工具箱 | 按社区反馈决定优先级 |
