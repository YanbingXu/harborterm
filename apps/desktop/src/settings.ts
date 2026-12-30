import type { ITheme } from "@xterm/xterm";

export type AppearanceMode = "system" | "dark" | "light";
export type CursorStyle = "block" | "bar" | "underline";
export type ThemePresetId =
  | "auto"
  | "harbor-dark"
  | "github-light"
  | "tokyo-night"
  | "one-dark"
  | "solarized-dark"
  | "solarized-light";

export interface TerminalSettings {
  appearance: AppearanceMode;
  themePreset: ThemePresetId;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  optionAsMeta: boolean;
  multilinePasteGuard: boolean;
  /** Conditional M5 feature flag per acceptance/manifest.yaml (default OFF). */
  remoteEditExplicitOverwrite: boolean;
  showResourceMonitor: boolean;
  copyOnSelect: boolean;
  rightClickPaste: boolean;
  logHighlight: boolean;
  historyDrawerOpen: boolean;
  sidebarWidth: number;
}

export const DEFAULT_SETTINGS: TerminalSettings = {
  appearance: "system",
  themePreset: "auto",
  fontFamily: '"SF Mono", "JetBrains Mono", Menlo, "PingFang SC", monospace',
  fontSize: 13,
  lineHeight: 1.35,
  cursorStyle: "block",
  cursorBlink: true,
  optionAsMeta: false,
  multilinePasteGuard: true,
  remoteEditExplicitOverwrite: false,
  showResourceMonitor: true,
  copyOnSelect: false,
  rightClickPaste: false,
  logHighlight: false,
  historyDrawerOpen: true,
  sidebarWidth: 268,
};

export const FONT_PRESETS: { label: string; value: string }[] = [
  {
    label: "SF Mono (macOS Default)",
    value: '"SF Mono", "JetBrains Mono", Menlo, "PingFang SC", monospace',
  },
  {
    label: "Menlo",
    value: 'Menlo, "SF Mono", "PingFang SC", monospace',
  },
  {
    label: "JetBrains Mono",
    value: '"JetBrains Mono", "SF Mono", Menlo, "PingFang SC", monospace',
  },
  {
    label: "Monaco",
    value: 'Monaco, Menlo, "PingFang SC", monospace',
  },
];

export const THEME_PRESETS: Record<
  Exclude<ThemePresetId, "auto">,
  { label: string; uiMode: "dark" | "light"; xterm: ITheme }
> = {
  "harbor-dark": {
    label: "Graphite Dark",
    uiMode: "dark",
    xterm: {
      background: "#18181a",
      foreground: "#e5e5ea",
      cursor: "#0a84ff",
      selectionBackground: "rgba(10, 132, 255, 0.30)",
      black: "#212124",
      red: "#ff7b72",
      green: "#3fb950",
      yellow: "#d29922",
      blue: "#58a6ff",
      magenta: "#bc8cff",
      cyan: "#39c5cf",
      white: "#b1bac4",
      brightBlack: "#6e7681",
      brightRed: "#ffa198",
      brightGreen: "#56d364",
      brightYellow: "#e3b341",
      brightBlue: "#79c0ff",
      brightMagenta: "#d2a8ff",
      brightCyan: "#56d4dd",
      brightWhite: "#f0f6fc",
    },
  },
  "github-light": {
    label: "GitHub Light",
    uiMode: "light",
    xterm: {
      background: "#ffffff",
      foreground: "#1f2328",
      cursor: "#0969da",
      selectionBackground: "rgba(9, 105, 218, 0.22)",
      black: "#24292f",
      red: "#cf222e",
      green: "#116329",
      yellow: "#4d2d00",
      blue: "#0969da",
      magenta: "#8250df",
      cyan: "#1b7c83",
      white: "#6e7781",
      brightBlack: "#57606a",
      brightRed: "#a40e26",
      brightGreen: "#1a7f37",
      brightYellow: "#633c01",
      brightBlue: "#218bff",
      brightMagenta: "#a475f9",
      brightCyan: "#3192aa",
      brightWhite: "#8c959f",
    },
  },
  "tokyo-night": {
    label: "Tokyo Night",
    uiMode: "dark",
    xterm: {
      background: "#1a1b26",
      foreground: "#c0caf5",
      cursor: "#7aa2f7",
      selectionBackground: "rgba(122, 162, 247, 0.30)",
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#a9b1d6",
      brightBlack: "#414868",
      brightRed: "#f7768e",
      brightGreen: "#9ece6a",
      brightYellow: "#e0af68",
      brightBlue: "#7aa2f7",
      brightMagenta: "#bb9af7",
      brightCyan: "#7dcfff",
      brightWhite: "#c0caf5",
    },
  },
  "one-dark": {
    label: "One Dark",
    uiMode: "dark",
    xterm: {
      background: "#1e2127",
      foreground: "#abb2bf",
      cursor: "#528bff",
      selectionBackground: "rgba(82, 139, 255, 0.30)",
      black: "#282c34",
      red: "#e06c75",
      green: "#98c379",
      yellow: "#e5c07b",
      blue: "#61afef",
      magenta: "#c678dd",
      cyan: "#56b6c2",
      white: "#abb2bf",
      brightBlack: "#5c6370",
      brightRed: "#e06c75",
      brightGreen: "#98c379",
      brightYellow: "#d19a66",
      brightBlue: "#61afef",
      brightMagenta: "#c678dd",
      brightCyan: "#56b6c2",
      brightWhite: "#ffffff",
    },
  },
  "solarized-dark": {
    label: "Solarized Dark",
    uiMode: "dark",
    xterm: {
      background: "#002b36",
      foreground: "#839496",
      cursor: "#93a1a1",
      selectionBackground: "rgba(147, 161, 161, 0.25)",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#586e75",
      brightRed: "#cb4b16",
      brightGreen: "#586e75",
      brightYellow: "#657b83",
      brightBlue: "#839496",
      brightMagenta: "#6c71c4",
      brightCyan: "#93a1a1",
      brightWhite: "#fdf6e3",
    },
  },
  "solarized-light": {
    label: "Solarized Light",
    uiMode: "light",
    xterm: {
      background: "#fdf6e3",
      foreground: "#657b83",
      cursor: "#586e75",
      selectionBackground: "rgba(88, 110, 117, 0.20)",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#002b36",
      brightRed: "#cb4b16",
      brightGreen: "#586e75",
      brightYellow: "#657b83",
      brightBlue: "#839496",
      brightMagenta: "#6c71c4",
      brightCyan: "#93a1a1",
      brightWhite: "#fdf6e3",
    },
  },
};

const STORAGE_KEY = "harborterm.settings.v1";

export function loadSettings(): TerminalSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<TerminalSettings>;
    const fontSize =
      typeof parsed.fontSize === "number" && parsed.fontSize >= 10 && parsed.fontSize <= 24
        ? Math.round(parsed.fontSize)
        : DEFAULT_SETTINGS.fontSize;
    const lineHeight =
      typeof parsed.lineHeight === "number" && parsed.lineHeight >= 1.0 && parsed.lineHeight <= 1.8
        ? Number(parsed.lineHeight.toFixed(2))
        : DEFAULT_SETTINGS.lineHeight;
    const appearance: AppearanceMode =
      parsed.appearance === "system" || parsed.appearance === "dark" || parsed.appearance === "light"
        ? parsed.appearance
        : DEFAULT_SETTINGS.appearance;
    const cursorStyle: CursorStyle =
      parsed.cursorStyle === "block" ||
      parsed.cursorStyle === "bar" ||
      parsed.cursorStyle === "underline"
        ? parsed.cursorStyle
        : DEFAULT_SETTINGS.cursorStyle;
    const themePreset: ThemePresetId =
      parsed.themePreset === "auto" ||
      (typeof parsed.themePreset === "string" && parsed.themePreset in THEME_PRESETS)
        ? (parsed.themePreset as ThemePresetId)
        : DEFAULT_SETTINGS.themePreset;

    return {
      appearance,
      themePreset,
      fontFamily:
        typeof parsed.fontFamily === "string" && parsed.fontFamily.trim()
          ? parsed.fontFamily
          : DEFAULT_SETTINGS.fontFamily,
      fontSize,
      lineHeight,
      cursorStyle,
      cursorBlink:
        typeof parsed.cursorBlink === "boolean" ? parsed.cursorBlink : DEFAULT_SETTINGS.cursorBlink,
      optionAsMeta:
        typeof parsed.optionAsMeta === "boolean"
          ? parsed.optionAsMeta
          : DEFAULT_SETTINGS.optionAsMeta,
      multilinePasteGuard:
        typeof parsed.multilinePasteGuard === "boolean"
          ? parsed.multilinePasteGuard
          : DEFAULT_SETTINGS.multilinePasteGuard,
      remoteEditExplicitOverwrite:
        typeof parsed.remoteEditExplicitOverwrite === "boolean"
          ? parsed.remoteEditExplicitOverwrite
          : DEFAULT_SETTINGS.remoteEditExplicitOverwrite,
      showResourceMonitor:
        typeof parsed.showResourceMonitor === "boolean"
          ? parsed.showResourceMonitor
          : DEFAULT_SETTINGS.showResourceMonitor,
      copyOnSelect:
        typeof parsed.copyOnSelect === "boolean"
          ? parsed.copyOnSelect
          : DEFAULT_SETTINGS.copyOnSelect,
      rightClickPaste:
        typeof parsed.rightClickPaste === "boolean"
          ? parsed.rightClickPaste
          : DEFAULT_SETTINGS.rightClickPaste,
      logHighlight:
        typeof parsed.logHighlight === "boolean"
          ? parsed.logHighlight
          : DEFAULT_SETTINGS.logHighlight,
      historyDrawerOpen:
        typeof parsed.historyDrawerOpen === "boolean"
          ? parsed.historyDrawerOpen
          : DEFAULT_SETTINGS.historyDrawerOpen,
      sidebarWidth:
        typeof parsed.sidebarWidth === "number" &&
        parsed.sidebarWidth >= 200 &&
        parsed.sidebarWidth <= 420
          ? Math.round(parsed.sidebarWidth)
          : DEFAULT_SETTINGS.sidebarWidth,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: TerminalSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export function resolveEffectiveTheme(
  settings: TerminalSettings,
  systemPrefersDark: boolean
): { uiMode: "dark" | "light"; xterm: ITheme } {
  if (settings.themePreset !== "auto") {
    const preset = THEME_PRESETS[settings.themePreset];
    if (preset) return { uiMode: preset.uiMode, xterm: preset.xterm };
  }
  const effectiveDark =
    settings.appearance === "system" ? systemPrefersDark : settings.appearance === "dark";
  return effectiveDark
    ? { uiMode: "dark", xterm: THEME_PRESETS["harbor-dark"].xterm }
    : { uiMode: "light", xterm: THEME_PRESETS["github-light"].xterm };
}
