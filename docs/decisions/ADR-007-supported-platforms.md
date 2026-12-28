# ADR-007: V1 支持平台与分发范围

- **日期**：2026-12-28
- **状态**：已冻结
- **关联契约**：`PRODUCT.md`、`acceptance/manifest.yaml`

## 1. 决策

- **V1 唯一支持平台**：Apple Silicon (`arm64`)，**macOS 15.0+**（已在 `tauri.conf.json` 与 `.app/Contents/Info.plist` 锁定 `LSMinimumSystemVersion = 15.0`）。
- **V1 明确排除**：Intel `x86_64` Mac、Mac App Store 沙盒分发（因本地 PTY、SSH Agent、XQuartz 通信与灵活文件工作流与 MAS 沙盒冲突）。
- **分发形态**：本地 D1 阶段产出 ad-hoc 签名 `.app` 与 `.dmg`；V1.0 公开阶段通过 GitHub Releases 分发经 Developer ID 签名、Apple 公证并 Staple 的 `.dmg`。
