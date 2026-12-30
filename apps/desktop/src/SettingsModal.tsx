import React, { useEffect, useState } from "react";
import {
  AppearanceMode,
  CursorStyle,
  FONT_PRESETS,
  TerminalSettings,
  THEME_PRESETS,
  ThemePresetId,
} from "./settings";
import { IconPalette, IconShield, IconSliders, IconType } from "./icons";

type SettingsTab = "appearance" | "typography" | "interaction" | "security";

interface SettingsModalProps {
  open: boolean;
  settings: TerminalSettings;
  activeRenderer: string;
  canToggleWebgl: boolean;
  onUpdateSettings: (patch: Partial<TerminalSettings>) => void;
  onResetDefaults: () => void;
  onToggleWebgl: (enabled: boolean) => void;
  onClose: () => void;
}

const SwitchRow: React.FC<{
  title: string;
  desc: string;
  checked: boolean;
  disabled?: boolean;
  statusLabel?: string;
  onToggle: (next: boolean) => void;
}> = ({ title, desc, checked, disabled, statusLabel, onToggle }) => (
  <div className="settings-row" style={disabled ? { opacity: 0.6 } : undefined}>
    <div className="settings-row-text">
      <div className="settings-row-title">{title}</div>
      <div className="settings-row-desc">{desc}</div>
    </div>
    {statusLabel ? (
      <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>
        {statusLabel}
      </span>
    ) : (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`mac-switch ${checked ? "on" : ""}`}
        onClick={() => !disabled && onToggle(!checked)}
      />
    )}
  </div>
);

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  activeRenderer,
  canToggleWebgl,
  onUpdateSettings,
  onResetDefaults,
  onToggleWebgl,
  onClose,
}) => {
  const [tab, setTab] = useState<SettingsTab>("appearance");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const navItems: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
    { id: "appearance", label: "外观", icon: <IconPalette size={14} /> },
    { id: "typography", label: "排版", icon: <IconType size={14} /> },
    { id: "interaction", label: "交互", icon: <IconSliders size={14} /> },
    { id: "security", label: "安全与高级", icon: <IconShield size={14} /> },
  ];

  const currentTitle = navItems.find((n) => n.id === tab)?.label ?? "偏好设置";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
        <nav className="settings-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              className={`settings-nav-btn ${tab === item.id ? "active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              <span className="settings-nav-icon">{item.icon}</span>
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="settings-pane">
          <div className="settings-header">
            <span className="settings-header-title">{currentTitle}</span>
            <button className="tb-btn btn-primary" onClick={onClose}>
              完成
            </button>
          </div>

          <div className="settings-content">
            {tab === "appearance" && (
              <>
                <div>
                  <div className="settings-section-label">外观模式</div>
                  <div className="settings-mode-seg">
                    {(
                      [
                        ["system", "跟随系统"],
                        ["light", "浅色"],
                        ["dark", "深色石墨"],
                      ] as [AppearanceMode, string][]
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        className={`settings-mode-btn ${settings.appearance === mode ? "active" : ""}`}
                        onClick={() => onUpdateSettings({ appearance: mode })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div
                    className="settings-section-label"
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
                  >
                    <span>终端配色</span>
                    <button
                      className="link-btn"
                      style={settings.themePreset === "auto" ? { color: "var(--accent)" } : undefined}
                      onClick={() => onUpdateSettings({ themePreset: "auto" })}
                    >
                      {settings.themePreset === "auto" ? "当前：跟随外观自动" : "恢复跟随外观"}
                    </button>
                  </div>
                  <div className="scheme-grid">
                    {(Object.entries(THEME_PRESETS) as [
                      Exclude<ThemePresetId, "auto">,
                      (typeof THEME_PRESETS)[Exclude<ThemePresetId, "auto">],
                    ][]).map(([id, preset]) => (
                      <button
                        key={id}
                        className={`scheme-card ${settings.themePreset === id ? "active" : ""}`}
                        onClick={() => onUpdateSettings({ themePreset: id })}
                      >
                        <div
                          className="scheme-thumb"
                          style={{
                            background: preset.xterm.background,
                            color: preset.xterm.foreground,
                          }}
                        >
                          <div>
                            <span style={{ color: preset.xterm.blue }}>~/src</span> git
                          </div>
                          <div style={{ color: preset.xterm.green }}>ok 42/42</div>
                        </div>
                        <div className="scheme-name">{preset.label}</div>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {tab === "typography" && (
              <div>
                <div className="settings-section-label">字体与光标</div>
                <div className="settings-group">
                  <div className="settings-row">
                    <span className="settings-row-title">字体</span>
                    <select
                      className="settings-select"
                      value={settings.fontFamily}
                      onChange={(e) => onUpdateSettings({ fontFamily: e.target.value })}
                    >
                      {FONT_PRESETS.map((fp) => (
                        <option key={fp.label} value={fp.value}>
                          {fp.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row-title">字号</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <input
                        type="range"
                        min={10}
                        max={24}
                        step={1}
                        value={settings.fontSize}
                        onChange={(e) => onUpdateSettings({ fontSize: Number(e.target.value) })}
                        style={{ width: 132 }}
                      />
                      <span className="mono-num" style={{ width: 34, textAlign: "right", color: "var(--text-muted)", fontSize: 12 }}>
                        {settings.fontSize}px
                      </span>
                    </div>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row-title">行高</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <input
                        type="range"
                        min={1.1}
                        max={1.6}
                        step={0.05}
                        value={settings.lineHeight}
                        onChange={(e) => onUpdateSettings({ lineHeight: Number(e.target.value) })}
                        style={{ width: 132 }}
                      />
                      <span className="mono-num" style={{ width: 34, textAlign: "right", color: "var(--text-muted)", fontSize: 12 }}>
                        {settings.lineHeight.toFixed(2)}
                      </span>
                    </div>
                  </div>

                  <div className="settings-row">
                    <span className="settings-row-title">光标样式</span>
                    <select
                      className="settings-select"
                      value={settings.cursorStyle}
                      onChange={(e) =>
                        onUpdateSettings({ cursorStyle: e.target.value as CursorStyle })
                      }
                    >
                      <option value="block">方块 (Block)</option>
                      <option value="bar">竖线 (Bar)</option>
                      <option value="underline">下划线 (Underline)</option>
                    </select>
                  </div>

                  <SwitchRow
                    title="光标闪烁"
                    desc="在聚焦终端内周期性闪烁输入光标"
                    checked={settings.cursorBlink}
                    onToggle={(v) => onUpdateSettings({ cursorBlink: v })}
                  />
                </div>
              </div>
            )}

            {tab === "interaction" && (
              <div>
                <div className="settings-section-label">输入与剪贴板</div>
                <div className="settings-group">
                  <SwitchRow
                    title="选中即复制"
                    desc="划选终端文字后通过原生 UTF-8 剪贴板自动复制"
                    checked={settings.copyOnSelect}
                    onToggle={(v) => onUpdateSettings({ copyOnSelect: v })}
                  />
                  <SwitchRow
                    title="右键粘贴"
                    desc="右键直接粘贴，保留多行确认弹窗"
                    checked={settings.rightClickPaste}
                    onToggle={(v) => onUpdateSettings({ rightClickPaste: v })}
                  />
                  <SwitchRow
                    title="Option 作为 Meta 键"
                    desc="用于 Vim / Emacs / tmux 快捷键"
                    checked={settings.optionAsMeta}
                    onToggle={(v) => onUpdateSettings({ optionAsMeta: v })}
                  />
                  <SwitchRow
                    title="多行粘贴确认"
                    desc="粘贴含换行符的文本前弹出预览，防止误执行"
                    checked={settings.multilinePasteGuard}
                    onToggle={(v) => onUpdateSettings({ multilinePasteGuard: v })}
                  />
                  <SwitchRow
                    title="状态栏远程资源监视"
                    desc="每 4 秒通过独立只读 SSH 通道采样 Linux 资源"
                    checked={settings.showResourceMonitor}
                    onToggle={(v) => onUpdateSettings({ showResourceMonitor: v })}
                  />
                </div>
              </div>
            )}

            {tab === "security" && (
              <>
                <div>
                  <div className="settings-section-label">渲染与实验性门禁</div>
                  <div className="settings-group">
                    <SwitchRow
                      title="WebGL GPU 渲染（当前窗格）"
                      desc="高吞吐日志滚动更流畅；异常时可随时切回 Canvas"
                      checked={activeRenderer === "webgl"}
                      disabled={!canToggleWebgl}
                      onToggle={onToggleWebgl}
                    />
                    <SwitchRow
                      title="M5 远程原文件原子覆盖"
                      desc="按安全基线（H04）在 M5 全部验收门禁通过前保持锁定"
                      checked={false}
                      disabled
                      statusLabel="已锁定"
                      onToggle={() => {}}
                    />
                  </div>
                </div>

                <div>
                  <div className="settings-section-label">重置</div>
                  <div className="settings-group">
                    <div className="settings-row">
                      <div className="settings-row-text">
                        <div className="settings-row-title">恢复默认设置</div>
                        <div className="settings-row-desc">仅重置界面与终端偏好，不影响已保存的 SSH 会话与片段</div>
                      </div>
                      <button className="tb-btn" onClick={onResetDefaults}>
                        恢复默认
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
