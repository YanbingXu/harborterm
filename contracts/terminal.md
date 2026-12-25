# 领域契约：IPC 通道与终端流控（contracts/terminal.md）

本契约冻结前端与 Rust 后端之间的三条 IPC 通道、终端字节流背压协议与渲染/焦点隔离边界。

---

## 1. 三条 IPC 通道分工

| 通道类别 | 承载内容 | 实现方式 | 硬约束 |
| :--- | :--- | :--- | :--- |
| **Command** | 连接、断开、resize、目录导航、上传、取消、认证回答 | 类型化 Tauri `invoke`（由 Rust 类型生成 TS 契约，CI 校验一致性） | 显式命令白名单、可取消、Rust 侧校验身份与代次 |
| **State Event** | 连接状态变化、传输进度、OSC 7 目录提示、结构化错误 | 定向事件或类型化 Channel | 必须携带 `(ConnectionId, ConnectionEpoch)` 及必要序号；禁止广播秘密 |
| **Terminal Stream** | 终端高吞吐输出字节流 | Tauri **Raw Binary Channel**（`InvokeResponseBody::Raw` → 前端 `ArrayBuffer` / `Uint8Array`） | **严禁 `Vec<u8>` JSON 序列化；严禁默认 Base64 编码** |

---

## 2. React 隔离与 xterm.js 生命周期规则

1. **禁止 React State 托管终端输出**：终端字节流直接进入独立的非响应式 `TerminalController` 并写入 `xterm.js` 实例，严禁存入 React State / Zustand / Redux。
2. **实例稳定性**：`xterm.js` 实例不得随 React 普通重渲染（如侧边栏折叠、传输进度更新、切换标签）被反复销毁重建。
3. **后台标签策略**：
   - 后台标签保持受控数据接收（受每 Pane 内存上限约束）；
   - 切回可见或窗口从最小化/多显示器切换恢复时，重新校准容器尺寸并向后端同步 `resize(rows, cols)`。
4. **渲染器降级**：默认渲染器必须先达到 M0-A 最低性能门槛；WebGL 作为可选加速路径，初始化失败或 GPU Context 丢失时必须无感回退至默认渲染器，终端保持可操作。

---

## 3. 累计字节偏移 ACK 背压流控合同

单纯定时批处理（如固定 16ms）无法防止高速输出撑爆 WKWebView 内存，必须采用**有界字节队列 + 消费确认（ACK）高低水位背压**：

```text
SSH Channel / Local PTY
  → Rust Bounded Byte Queue (每 Pane 上限 1 MiB，全局在途上限 16 MiB)
  → Tauri Raw Binary Channel (Chunk: 16–64 KiB，按时间/字节双触发)
  → TerminalController
  → xterm.write(Uint8Array, callback)
  → Parser Callback 触发累计偏移 ACK (TerminalAck)
  → Rust 释放字节配额并恢复拉取（低水位 256 KiB）
```

### 帧与 ACK 结构
```text
TerminalChunk {
  pane_id: PaneId,
  epoch: ConnectionEpoch,
  stream_generation: StreamGeneration,
  sequence: u64,
  byte_offset: u64,   // 累计发送字节偏移（块尾）
  payload: Bytes,     // 原始字节，避免跨块拆坏 UTF-8 / ANSI 序列
}

TerminalAck {
  pane_id: PaneId,
  epoch: ConnectionEpoch,
  stream_generation: StreamGeneration,
  consumed_offset: u64, // 累计已消费字节偏移
}
```

### 必须处理的边界条件
- 重复 ACK、乱序 ACK、旧 `ConnectionEpoch` / 旧 `StreamGeneration` ACK 必须安全忽略；
- React StrictMode 重复挂载、视图重绑时递增 `StreamGeneration`；
- 用户输入（尤其 `Ctrl+C`）与控制指令走独立高优先级通道，**绝不被高输出队列阻塞**；
- 单个刷屏终端不得阻塞其他标签页，也不得为省内存静默丢弃字节；
- SSH 连接上 PTY 暂停拉取时，**不得导致同一连接上的 SFTP、心跳或取消事件永久死锁**（M0-B 必测 `R05` / `P02` / `P03`）；
- `xterm.write` callback 仅代表解析器消费完成，不代表屏幕已绘制，因此数据完整性与视觉回显延迟须分别验收。

---

## 4. M0 初始预算参数（M0 实测后按 ADR-004 校准）

| 参数 | 初始值 |
| :--- | :--- |
| 单次发送块大小 | `16 KiB – 64 KiB` |
| 单 Pane 最大未确认输出 | `1 MiB` |
| 恢复发送低水位 | `256 KiB` |
| 应用层终端总在途预算 | `16 MiB` |
| 滚动历史上限（Scrollback） | 默认 `10,000` 行（可配置上限，防内存无界增长） |
