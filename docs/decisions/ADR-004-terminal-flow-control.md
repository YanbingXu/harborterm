# ADR-004: 终端流控与 Binary IPC 协议（36B Raw Frame + 原子字节配额 ACK）

- **日期**：2026-12-28
- **状态**：已实现并经 Rust Core 单元测试验证（端到端 WKWebView 背压基准待补）
- **关联契约**：`contracts/terminal.md`、`UI04`、`UI05`、`P12`

## 1. 决策

所有本地 PTY 与 SSH 终端输出统一通过 Tauri `Channel<InvokeResponseBody::Raw>` 传输 36 字节小端定长二进制帧头（`pane_id`, `epoch`, `stream_generation`, `sequence`, `byte_offset_end`）+ 原始 UTF-8/ANSI 字节负载；后端维护单 Pane 与全局原子字节配额，前端在 `xterm.write` 解析回调完成后回传累计消费偏移量（ACK）。

## 2. 关键不变量与已知待加固点

- **已验证不变量**：`crates/core/src/flow_control.rs` 已覆盖重复释放防护（H01）与 `on_close` 后迟到 ACK 隔离；`pty_manager.rs` 128 MiB 吞吐校验与 `Ctrl+C` < 1s 终止单测 PASS；前端 `terminalController.ts` 已加 ACK 失败上限与退避、32 KiB 输入分块。
- **待加固项**：本地 PTY 阻塞写入与 `close_pane` 线程 join 需进一步在阻塞子进程反例下验证；128 MiB 吞吐目前仅在 Rust Core 层实测，需补齐穿过 WKWebView/`xterm.js` 的实机基准。
