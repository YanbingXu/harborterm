import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AuthMethodKind,
  PaneStats,
  SshConnectSpec,
  TerminalController,
} from "./terminalController";
import {
  AppearanceMode,
  CursorStyle,
  DEFAULT_SETTINGS,
  FONT_PRESETS,
  loadSettings,
  resolveEffectiveTheme,
  saveSettings,
  TerminalSettings,
  THEME_PRESETS,
  ThemePresetId,
} from "./settings";
import {
  collectPanes,
  countPanes,
  findFirstPaneId,
  PaneDescriptor,
  removePaneFromTree,
  SplitDirection,
  SplitNode,
  splitPaneInTree,
  updateSplitRatio,
} from "./splitTree";
import {
  clearLegacyPersistedHistory,
  HistoryEntry,
  loadSnippets,
  Osc633Event,
  recordHistoryCommand,
  REMOTE_BASH_INTEGRATION_SNIPPET,
  REMOTE_ZSH_INTEGRATION_SNIPPET,
  sanitizeCommandForFill,
  saveSnippets,
  SnippetEntry,
} from "./historyStore";
import { HistoryDrawer } from "./HistoryDrawer";
import { CommandPalette, PaletteAction, PaletteProfile } from "./CommandPalette";
import {
  IconClose,
  IconDownload,
  IconEdit,
  IconFile,
  IconFolder,
  IconGear,
  IconHistory,
  IconKey,
  IconLink,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSidebar,
  IconSplitH,
  IconSplitV,
  IconTrash,
  IconUp,
  IconUpload,
} from "./icons";

interface PortForwardInfo {
  forward_id: number;
  bind_addr: string;
  local_port: number;
  remote_host: string;
  remote_port: number;
}

const SESSION_COLOR_PALETTE = [
  "#3fb950", // emerald (dev/container)
  "#4c9aff", // blue (host/bastion)
  "#f0883e", // amber (staging)
  "#f85149", // red (production/critical)
  "#a371f7", // violet (gpu/lab)
  "#8b949e", // slate (default)
];
const SESSION_COLORS_KEY = "harborterm.sessionColors.v1";
const STARTUP_COMMANDS_KEY = "harborterm.startupCommands.v1";

function loadStartupCommands(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(STARTUP_COMMANDS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveStartupCommands(map: Record<string, string>): void {
  try {
    window.localStorage.setItem(STARTUP_COMMANDS_KEY, JSON.stringify(map));
  } catch {
    // ignore quota
  }
}

function loadSessionColors(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(SESSION_COLORS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

interface RemoteResourceSample {
  supported: boolean;
  cpu_total_ticks: number;
  cpu_idle_ticks: number;
  load_1m: number | null;
  mem_total_kb: number;
  mem_used_kb: number;
  disk_mount: string;
  disk_total_kb: number;
  disk_used_kb: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
  sampled_at_ms: number;
}

interface ResourceMetricsView {
  supported: boolean;
  cpuPct: number | null;
  load1m: number | null;
  memUsedGb: number;
  memTotalGb: number;
  memPct: number;
  diskMount: string;
  diskUsedGb: number;
  diskTotalGb: number;
  diskPct: number;
  rxKbps: number | null;
  txKbps: number | null;
}

function formatCleanError(raw: string): string {
  const trimmed = raw.trim();
  // Deduplicate repeated "X: X" segments like "Permission denied: Permission denied"
  const parts = trimmed.split(": ");
  if (parts.length >= 2) {
    const deduped: string[] = [];
    for (const p of parts) {
      if (deduped.length === 0 || deduped[deduped.length - 1].toLowerCase() !== p.toLowerCase()) {
        deduped.push(p);
      }
    }
    return deduped.join(": ");
  }
  return trimmed;
}

function formatRate(kbps: number | null): string {
  if (kbps === null || !Number.isFinite(kbps) || kbps < 0) return "0K/s";
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)}M/s`;
  return `${Math.round(kbps)}K/s`;
}

type SidebarMode = "sessions" | "sftp";

interface SshProfile {
  id: string;
  name: string;
  group_name: string;
  host: string;
  port: number;
  username: string;
  auth_method: AuthMethodKind;
  key_path: string | null;
  favorite: boolean;
  jump_profile_id: string | null;
  forward_x11: boolean;
}

interface X11ProbeStatus {
  available: boolean;
  xquartz_installed: boolean;
  display: string | null;
  note: string;
}

interface SshConfigImportReport {
  imported: SshProfile[];
  skipped_directives: string[];
  warnings: string[];
}

interface TabModel {
  id: string;
  title: string;
  root: SplitNode;
  activePaneId: string;
}

interface HostKeyPrompt {
  challenge_id: number;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
}

interface KbdPromptItem {
  text: string;
  echo: boolean;
}

interface KbdChallenge {
  challenge_id: number;
  host: string;
  port: number;
  user: string;
  name: string;
  instructions: string;
  prompts: KbdPromptItem[];
}

interface RemoteEntry {
  entry_id: number;
  display_name: string;
  kind: "dir" | "file" | "symlink" | "other";
  size: number | null;
  modified: number | null;
  permissions: number | null;
}

interface TransferProgressEvent {
  pane_id: number;
  transfer_id: number;
  direction: string;
  file_name: string;
  bytes_transferred: number;
  total_bytes: number | null;
  done: boolean;
}

interface LocalFileGrant {
  grant_id: string;
  file_name: string;
}

interface RemoteEditHandle {
  edit_id: number;
  pane_id: number;
  epoch: number;
  display_name: string;
  remote_path: string;
  local_path: string;
  initial_sha256: string;
}

type SaveEditOutcome =
  | { status: "saved"; bytes_written: number; new_sha256: string }
  | { status: "no_changes" }
  | {
      status: "commit_outcome_unknown";
      target: string;
      staged_temp: string;
      local_path: string;
      local_sha256: string;
      recovery_file: string;
      reason: string;
    };

interface SftpPaneState {
  path: string;
  pathInput: string;
  entries: RemoteEntry[];
  error: string | null;
  loading: boolean;
  follow: boolean;
  followStatus: string;
  initialized: boolean;
}

const DEFAULT_SFTP_STATE: SftpPaneState = {
  path: "/",
  pathInput: "/",
  entries: [],
  error: null,
  loading: false,
  follow: true,
  followStatus: "OSC 7 Ready",
  initialized: false,
};

function sftpKeyOf(paneId: number, epoch: number): string {
  return `${paneId}:${epoch}`;
}

/**
 * P1-2: Strict OSC 7 host verification per contracts/files.md —
 * rejects empty host for non-loopback remotes and rejects mismatched FQDNs
 * so nested SSH sessions cannot navigate the outer server's SFTP sidebar.
 */
function osc7HostMatches(oscHost: string, connectedHost: string): boolean {
  const oh = oscHost.trim().toLowerCase();
  const ch = connectedHost.trim().toLowerCase();
  const isLoopback = ch === "127.0.0.1" || ch === "::1" || ch === "localhost";
  if (!oh) return isLoopback;
  if (oh === ch) return true;
  if (oh === "localhost" && isLoopback) return true;
  // Only allow bare short hostname (no dots) matching the exact first label of a non-IP FQDN
  if (!oh.includes(".") && ch.includes(".")) {
    const chFirst = ch.split(".")[0];
    if (chFirst && !/^\d+$/.test(chFirst) && oh === chFirst) {
      return true;
    }
  }
  return false;
}

let seq = 1;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

function formatBytes(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function PaneSurface({
  pane,
  isActive,
  visible,
  showHeader,
  broadcastActive,
  controller,
  onFocus,
  onClose,
}: {
  pane: PaneDescriptor;
  isActive: boolean;
  visible: boolean;
  showHeader: boolean;
  broadcastActive: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
  onClose: (paneId: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    void controller.attachPane(pane.id, el, pane.kind, pane.sshSpec);
  }, [controller, pane]);

  useEffect(() => {
    if (!visible) return;
    const rafId = requestAnimationFrame(() => {
      controller.fitPane(pane.id);
      if (isActive) controller.focusPane(pane.id);
    });
    return () => cancelAnimationFrame(rafId);
  }, [controller, isActive, pane.id, visible]);

  return (
    <div
      className={`pane-surface ${showHeader ? "pane-multi" : "pane-single"} ${
        isActive ? "pane-active" : "pane-inactive"
      } ${broadcastActive ? "pane-broadcast" : ""}`}
      data-pane-id={pane.id}
      onMouseDown={() => {
        onFocus(pane.id);
        controller.focusPane(pane.id);
      }}
    >
      {showHeader && (
        <div className="pane-header">
          <span className="pane-header-title" title={pane.title}>
            {pane.kind === "ssh" ? "● " : ""}
            {pane.title}
          </span>
          <div className="pane-header-actions">
            <button
              className="pane-mini-btn close"
              title="关闭窗格 (⌘W)"
              onClick={(e) => {
                e.stopPropagation();
                onClose(pane.id);
              }}
            >
              <IconClose size={11} />
            </button>
          </div>
        </div>
      )}
      <div className="pane-host" ref={hostRef} />
    </div>
  );
}

function SplitTreeView({
  node,
  activePaneId,
  visible,
  showHeaders,
  broadcastActive,
  controller,
  onFocus,
  onClose,
  onResizeSplit,
}: {
  node: SplitNode;
  activePaneId: string;
  visible: boolean;
  showHeaders: boolean;
  broadcastActive: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
  onClose: (paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  if (node.type === "pane") {
    return (
      <PaneSurface
        key={node.pane.id}
        pane={node.pane}
        isActive={visible && node.pane.id === activePaneId}
        visible={visible}
        showHeader={showHeaders}
        broadcastActive={broadcastActive}
        controller={controller}
        onFocus={onFocus}
        onClose={onClose}
      />
    );
  }

  const isHorizontal = node.direction === "horizontal";

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    setDragging(true);
    const rect = container.getBoundingClientRect();

    const onMove = (ev: MouseEvent) => {
      const ratio = isHorizontal
        ? (ev.clientX - rect.left) / Math.max(1, rect.width)
        : (ev.clientY - rect.top) / Math.max(1, rect.height);
      onResizeSplit(node.id, ratio);
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const firstPct = `${(node.ratio * 100).toFixed(3)}%`;
  const secondPct = `${((1 - node.ratio) * 100).toFixed(3)}%`;

  return (
    <div
      ref={containerRef}
      className={`split-container ${isHorizontal ? "split-horizontal" : "split-vertical"}`}
    >
      <div className="split-child" style={{ flexBasis: firstPct, flexGrow: 0, flexShrink: 0 }}>
        <SplitTreeView
          node={node.first}
          activePaneId={activePaneId}
          visible={visible}
          showHeaders={showHeaders}
          broadcastActive={broadcastActive}
          controller={controller}
          onFocus={onFocus}
          onClose={onClose}
          onResizeSplit={onResizeSplit}
        />
      </div>
      <div
        className={`split-divider ${
          isHorizontal ? "split-divider-horizontal" : "split-divider-vertical"
        } ${dragging ? "dragging" : ""}`}
        onMouseDown={handleMouseDown}
      />
      <div className="split-child" style={{ flexBasis: secondPct, flexGrow: 1, flexShrink: 1 }}>
        <SplitTreeView
          node={node.second}
          activePaneId={activePaneId}
          visible={visible}
          showHeaders={showHeaders}
          broadcastActive={broadcastActive}
          controller={controller}
          onFocus={onFocus}
          onClose={onClose}
          onResizeSplit={onResizeSplit}
        />
      </div>
    </div>
  );
}

export function App() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("sessions");
  const [settings, setSettings] = useState<TerminalSettings>(() => loadSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true
  );
  const [statsMap, setStatsMap] = useState<Record<string, PaneStats>>({});

  // SQLite Profiles (M2)
  const [profiles, setProfiles] = useState<SshProfile[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [showNewProfile, setShowNewProfile] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftGroup, setDraftGroup] = useState("Default");
  const [draftHost, setDraftHost] = useState("");
  const [draftPort, setDraftPort] = useState("22");
  const [draftUser, setDraftUser] = useState("");
  const [draftAuth, setDraftAuth] = useState<AuthMethodKind>("key_file");
  const [draftKeyPath, setDraftKeyPath] = useState("");
  const [draftJumpId, setDraftJumpId] = useState("");
  const [draftForwardX11, setDraftForwardX11] = useState(false);
  const [x11Probe, setX11Probe] = useState<X11ProbeStatus | null>(null);

  // Password / Passphrase connect modal (supports target + jump + optional macOS Keychain)
  const [connectPromptProfile, setConnectPromptProfile] = useState<SshProfile | null>(null);
  const [connectPromptMode, setConnectPromptMode] = useState<"tab" | "split">("tab");
  const [connectSecret, setConnectSecret] = useState("");
  const [connectJumpSecret, setConnectJumpSecret] = useState("");
  const [saveToKeychain, setSaveToKeychain] = useState(false);

  // H07: Queued host key verification & keyboard-interactive challenges so
  // concurrent connection prompts never overwrite one another.
  const [hostKeyQueue, setHostKeyQueue] = useState<HostKeyPrompt[]>([]);
  const [kbdQueue, setKbdQueue] = useState<KbdChallenge[]>([]);
  const [kbdAnswers, setKbdAnswers] = useState<string[]>([]);
  const hostKeyPrompt = hostKeyQueue[0] ?? null;
  const kbdChallenge = kbdQueue[0] ?? null;

  // P0-3: SFTP modal freezes full connection & entry identity at open time
  const [sftpAction, setSftpAction] = useState<
    | { kind: "mkdir"; paneId: number; epoch: number; remoteDir: string; host: string; value: string }
    | { kind: "rename"; paneId: number; epoch: number; remoteDir: string; host: string; entry: RemoteEntry; value: string }
    | { kind: "delete"; paneId: number; epoch: number; remoteDir: string; host: string; entry: RemoteEntry }
    | null
  >(null);
  // Conditional M5 remote edit sessions (gated by settings.remoteEditExplicitOverwrite)
  const [activeEdits, setActiveEdits] = useState<RemoteEditHandle[]>([]);
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const [editConflict, setEditConflict] = useState<{
    handle: RemoteEditHandle;
    message: string;
  } | null>(null);

  // M3: Terminal Find bar & Multi-line Paste Guard
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingPasteText, setPendingPasteText] = useState<string | null>(null);

  // UI/UX v2: Resizable sidebar, SFTP hidden files, History/Snippets drawer, Command Palette, Broadcast Input, Remote Resources
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => settings.sidebarWidth);
  const [sidebarDragging, setSidebarDragging] = useState(false);
  const [showHiddenFiles, setShowHiddenFiles] = useState(false);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState<boolean>(
    () => settings.historyDrawerOpen
  );
  // H02: Auto-collected history stays strictly in-memory per session (never persisted to localStorage)
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [shellIntegrationByPane, setShellIntegrationByPane] = useState<Record<string, boolean>>({});
  const [snippets, setSnippets] = useState<SnippetEntry[]>(() => loadSnippets());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [broadcastByTab, setBroadcastByTab] = useState<Record<string, boolean>>({});

  useEffect(() => {
    clearLegacyPersistedHistory();
  }, []);
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<SshProfile | null>(null);
  const [resourceView, setResourceView] = useState<ResourceMetricsView | null>(null);
  const [resourcePopoverOpen, setResourcePopoverOpen] = useState(false);
  const [x11DiagOpen, setX11DiagOpen] = useState(false);
  const [sessionColors, setSessionColors] = useState<Record<string, string>>(() =>
    loadSessionColors()
  );
  const [startupCommands, setStartupCommands] = useState<Record<string, string>>(() =>
    loadStartupCommands()
  );
  const [draftStartupCmd, setDraftStartupCmd] = useState("");
  const [editingStartupProfile, setEditingStartupProfile] = useState<{
    profile: SshProfile;
    value: string;
  } | null>(null);
  const startupFiredRef = useRef<Set<string>>(new Set());
  const [tunnelsOpen, setTunnelsOpen] = useState(false);
  const [activeTunnels, setActiveTunnels] = useState<PortForwardInfo[]>([]);
  const [tunnelLocalPort, setTunnelLocalPort] = useState("8888");
  const [tunnelRemoteHost, setTunnelRemoteHost] = useState("127.0.0.1");
  const [tunnelRemotePort, setTunnelRemotePort] = useState("8888");
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const prevResourceSampleRef = useRef<{ key: string; sample: RemoteResourceSample } | null>(null);

  // P0-3: Per-(paneId, epoch) isolated SFTP state + latest request sequence per pane
  const [sftpByPane, setSftpByPane] = useState<Record<string, SftpPaneState>>({});
  const sftpSeqByPaneRef = useRef<Record<string, number>>({});
  const [transfersByPane, setTransfersByPane] = useState<Record<number, TransferProgressEvent[]>>({});
  const [dragHovering, setDragHovering] = useState(false);

  const osc7CallbackRef = useRef<(uiPaneId: string, host: string, path: string) => void>(() => {});
  const shellIntegrationCallbackRef = useRef<(uiPaneId: string, ev: Osc633Event) => void>(() => {});
  const rightClickPasteRef = useRef<(uiPaneId: string) => void>(() => {});
  const linkActivateRef = useRef<(uiPaneId: string, kind: "url" | "path", value: string) => void>(
    () => {}
  );

  const controllerRef = useRef<TerminalController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new TerminalController(
      (uiPaneId, stats) => {
        setStatsMap((prev) => ({ ...prev, [uiPaneId]: stats }));
      },
      (uiPaneId, host, path) => {
        osc7CallbackRef.current(uiPaneId, host, path);
      },
      (uiPaneId, ev) => {
        shellIntegrationCallbackRef.current(uiPaneId, ev);
      },
      (uiPaneId) => {
        rightClickPasteRef.current(uiPaneId);
      },
      (uiPaneId, kind, value) => {
        linkActivateRef.current(uiPaneId, kind, value);
      }
    );
  }
  const controller = controllerRef.current;

  const [tabs, setTabs] = useState<TabModel[]>(() => [
    {
      id: "tab-1",
      title: "Local zsh",
      root: { type: "pane", pane: { id: "pane-1", title: "Local zsh", kind: "local" } },
      activePaneId: "pane-1",
    },
  ]);
  const [activeTabId, setActiveTabId] = useState("tab-1");

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activePaneId = activeTab?.activePaneId ?? "";
  const activeStats = activePaneId ? statsMap[activePaneId] : undefined;
  const activeRenderer = activeStats?.rendererMode ?? controller.getRendererMode(activePaneId);
  const activeSsh = activeStats?.sshInfo;
  const activeSftpKey =
    activeStats?.kind === "ssh" && activeStats.backendPaneId > 0
      ? sftpKeyOf(activeStats.backendPaneId, activeStats.epoch)
      : null;
  const activeSftpState: SftpPaneState = activeSftpKey
    ? (sftpByPane[activeSftpKey] ?? DEFAULT_SFTP_STATE)
    : DEFAULT_SFTP_STATE;

  const updateSftpState = useCallback(
    (key: string, updater: (prev: SftpPaneState) => SftpPaneState) => {
      setSftpByPane((prev) => ({
        ...prev,
        [key]: updater(prev[key] ?? DEFAULT_SFTP_STATE),
      }));
    },
    []
  );

  // Track macOS system Light/Dark changes in real time
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (ev: MediaQueryListEvent) => setSystemPrefersDark(ev.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Persist settings and apply effective theme/font/cursor options to DOM & all xterm panes
  useEffect(() => {
    saveSettings(settings);
    const resolved = resolveEffectiveTheme(settings, systemPrefersDark);
    document.documentElement.dataset.theme = resolved.uiMode;
    controller.applyAppearance({
      theme: resolved.xterm,
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      lineHeight: settings.lineHeight,
      cursorStyle: settings.cursorStyle,
      cursorBlink: settings.cursorBlink,
      optionAsMeta: settings.optionAsMeta,
    });
    controller.setInteractionOptions({
      copyOnSelect: settings.copyOnSelect,
      rightClickPaste: settings.rightClickPaste,
      logHighlight: settings.logHighlight,
    });
  }, [controller, settings, systemPrefersDark]);

  // Persist history drawer open/closed preference
  useEffect(() => {
    setSettings((prev) =>
      prev.historyDrawerOpen === historyDrawerOpen
        ? prev
        : { ...prev, historyDrawerOpen }
    );
  }, [historyDrawerOpen]);

  const cycleProfileColor = useCallback((profileId: string) => {
    setSessionColors((prev) => {
      const cur = prev[profileId];
      const idx = cur ? SESSION_COLOR_PALETTE.indexOf(cur) : -1;
      const nextColor = SESSION_COLOR_PALETTE[(idx + 1) % SESSION_COLOR_PALETTE.length];
      const next = { ...prev, [profileId]: nextColor };
      try {
        window.localStorage.setItem(SESSION_COLORS_KEY, JSON.stringify(next));
      } catch {
        // ignore quota
      }
      return next;
    });
  }, []);

  const refreshActiveTunnels = useCallback(async () => {
    if (activeStats?.kind !== "ssh" || activeStats.backendPaneId <= 0) {
      setActiveTunnels([]);
      return;
    }
    try {
      const list = await invoke<PortForwardInfo[]>("ssh_list_local_forwards", {
        paneId: activeStats.backendPaneId,
      });
      setActiveTunnels(list);
    } catch {
      setActiveTunnels([]);
    }
  }, [activeStats?.backendPaneId, activeStats?.kind]);

  useEffect(() => {
    void refreshActiveTunnels();
  }, [refreshActiveTunnels]);

  // Execute optional per-profile Startup Command once after SSH pane connects
  useEffect(() => {
    for (const tab of tabs) {
      for (const pane of collectPanes(tab.root)) {
        const pid = pane.sshSpec?.profile_id;
        if (!pid) continue;
        const cmd = startupCommands[pid]?.trim();
        if (!cmd) continue;
        const st = statsMap[pane.id];
        if (!st || st.kind !== "ssh" || st.backendPaneId <= 0 || st.error) continue;
        const fireKey = `${pane.id}:${st.backendPaneId}:${st.epoch}`;
        if (startupFiredRef.current.has(fireKey)) continue;
        startupFiredRef.current.add(fireKey);
        const uiPaneId = pane.id;
        window.setTimeout(() => {
          controller.sendRawInput(uiPaneId, `${cmd}\r`);
        }, 350);
      }
    }
  }, [controller, startupCommands, statsMap, tabs]);

  // H02 Shell Integration: Accept ONLY explicit OSC 633 command submission
  // events from local zsh preexec or opt-in remote Bash/zsh integration.
  // Kept strictly in memory and bound to the emitting pane/session.
  shellIntegrationCallbackRef.current = (uiPaneId: string, ev: Osc633Event) => {
    setShellIntegrationByPane((prev) => (prev[uiPaneId] ? prev : { ...prev, [uiPaneId]: true }));
    if (ev.kind === "command") {
      const ownerTab = tabs.find((t) => collectPanes(t.root).some((p) => p.id === uiPaneId));
      const st = statsMap[uiPaneId];
      const sessionKey =
        st?.kind === "ssh" && st.sshInfo
          ? `${st.sshInfo.username}@${st.sshInfo.host}:${st.sshInfo.port}`
          : "local";
      const sessionTitle = ownerTab?.title ?? sessionKey;
      setHistoryEntries((prev) =>
        recordHistoryCommand(prev, ev.command, sessionKey, sessionTitle, uiPaneId)
      );
    }
  };

  rightClickPasteRef.current = (uiPaneId: string) => {
    void invoke<string>("clipboard_read_text")
      .catch(() => navigator.clipboard.readText())
      .then((text) => {
        if (!text) return;
        if (settings.multilinePasteGuard && (text.includes("\n") || text.includes("\r"))) {
          setPendingPasteText(text);
        } else {
          controller.pasteText(uiPaneId, text);
        }
      })
      .catch(() => {});
  };

  linkActivateRef.current = (uiPaneId: string, kind: "url" | "path", value: string) => {
    if (kind === "url") {
      void invoke("open_external_url", { url: value }).catch(() => {});
      return;
    }
    const st = statsMap[uiPaneId];
    if (st?.kind === "ssh" && st.backendPaneId > 0 && st.sshInfo?.sftpReady) {
      setSidebarOpen(true);
      setSidebarMode("sftp");
      void loadSftpDir(st.backendPaneId, st.epoch, value, { pauseFollow: true });
    }
  };

  // Remote host read-only resource polling (every 4s for active SSH pane)
  useEffect(() => {
    setResourceView(null);
    setResourcePopoverOpen(false);
    prevResourceSampleRef.current = null;
    if (
      !settings.showResourceMonitor ||
      activeStats?.kind !== "ssh" ||
      activeStats.backendPaneId <= 0
    ) {
      return;
    }
    const paneId = activeStats.backendPaneId;
    const epoch = activeStats.epoch;
    const sampleKey = `${paneId}:${epoch}`;
    let cancelled = false;

    const pollOnce = async () => {
      try {
        const sample = await invoke<RemoteResourceSample>("ssh_sample_resources", {
          paneId,
          epoch,
        });
        if (cancelled) return;
        if (!sample.supported) {
          setResourceView(null);
          return;
        }
        const prev = prevResourceSampleRef.current;
        let cpuPct: number | null = null;
        let rxKbps: number | null = null;
        let txKbps: number | null = null;
        if (prev && prev.key === sampleKey) {
          const dticks = sample.cpu_total_ticks - prev.sample.cpu_total_ticks;
          const didle = sample.cpu_idle_ticks - prev.sample.cpu_idle_ticks;
          if (dticks > 0) {
            cpuPct = Math.max(0, Math.min(100, Math.round(((dticks - didle) / dticks) * 100)));
          }
          const dtSec = Math.max(0.5, (sample.sampled_at_ms - prev.sample.sampled_at_ms) / 1000);
          if (sample.net_rx_bytes >= prev.sample.net_rx_bytes) {
            rxKbps = (sample.net_rx_bytes - prev.sample.net_rx_bytes) / 1024 / dtSec;
          }
          if (sample.net_tx_bytes >= prev.sample.net_tx_bytes) {
            txKbps = (sample.net_tx_bytes - prev.sample.net_tx_bytes) / 1024 / dtSec;
          }
        }
        prevResourceSampleRef.current = { key: sampleKey, sample };
        const memTotalGb = sample.mem_total_kb / (1024 * 1024);
        const memUsedGb = sample.mem_used_kb / (1024 * 1024);
        const memPct =
          sample.mem_total_kb > 0 ? Math.round((sample.mem_used_kb / sample.mem_total_kb) * 100) : 0;
        const diskTotalGb = sample.disk_total_kb / (1024 * 1024);
        const diskUsedGb = sample.disk_used_kb / (1024 * 1024);
        const diskPct =
          sample.disk_total_kb > 0
            ? Math.round((sample.disk_used_kb / sample.disk_total_kb) * 100)
            : 0;
        setResourceView({
          supported: true,
          cpuPct,
          load1m: sample.load_1m,
          memUsedGb,
          memTotalGb,
          memPct,
          diskMount: sample.disk_mount || "/",
          diskUsedGb,
          diskTotalGb,
          diskPct,
          rxKbps,
          txKbps,
        });
      } catch {
        // Silent degradation if disconnected or exec disabled
      }
    };

    void pollOnce();
    const timer = window.setInterval(() => {
      void pollOnce();
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeStats?.backendPaneId, activeStats?.epoch, activeStats?.kind, settings.showResourceMonitor]);

  const adjustFontSize = useCallback((delta: number | "reset") => {
    setSettings((prev) => ({
      ...prev,
      fontSize:
        delta === "reset"
          ? DEFAULT_SETTINGS.fontSize
          : Math.max(10, Math.min(24, prev.fontSize + delta)),
    }));
  }, []);

  const reloadProfiles = useCallback(async () => {
    try {
      const list = await invoke<SshProfile[]>("list_profiles");
      setProfiles(list);
    } catch {
      // Ignore initial load error
    }
  }, []);

  useEffect(() => {
    void reloadProfiles();
    void invoke<X11ProbeStatus>("probe_x11_status")
      .then((res) => setX11Probe(res))
      .catch(() => {});
  }, [reloadProfiles]);

  // Listen to backend host-key, keyboard-interactive/OTP & transfer progress events
  useEffect(() => {
    const unlistenHk = listen<HostKeyPrompt>("harborterm://host-key-prompt", (ev) => {
      setHostKeyQueue((prev) => [...prev, ev.payload]);
    });
    const unlistenKbd = listen<KbdChallenge>("harborterm://kbd-prompt", (ev) => {
      setKbdQueue((prev) => {
        if (prev.length === 0) {
          setKbdAnswers(ev.payload.prompts.map(() => ""));
        }
        return [...prev, ev.payload];
      });
    });
    const unlistenTx = listen<TransferProgressEvent>("harborterm://transfer-progress", (ev) => {
      const item = ev.payload;
      setTransfersByPane((prev) => {
        const list = prev[item.pane_id] ?? [];
        if (item.done) {
          const next = list.filter((t) => t.transfer_id !== item.transfer_id);
          return { ...prev, [item.pane_id]: next };
        }
        const exists = list.some((t) => t.transfer_id === item.transfer_id);
        const next = exists
          ? list.map((t) => (t.transfer_id === item.transfer_id ? item : t))
          : [...list, item];
        return { ...prev, [item.pane_id]: next };
      });
    });
    return () => {
      void unlistenHk.then((f) => f());
      void unlistenKbd.then((f) => f());
      void unlistenTx.then((f) => f());
    };
  }, []);

  // P0-3 & H14: Per-(paneId, epoch) SFTP listing with monotonic sequence guard.
  // Explicitly distinguishes "ok" | "stale" | "error" so discarded out-of-order
  // responses never pause OSC 7 follow or overwrite newer state.
  const loadSftpDir = useCallback(
    async (
      backendPaneId: number,
      epoch: number,
      dir: string,
      options?: { silentError?: boolean; pauseFollow?: boolean }
    ): Promise<"ok" | "stale" | "error"> => {
      const key = sftpKeyOf(backendPaneId, epoch);
      const reqSeq = (sftpSeqByPaneRef.current[key] ?? 0) + 1;
      sftpSeqByPaneRef.current[key] = reqSeq;

      updateSftpState(key, (prev) => ({
        ...prev,
        loading: true,
        error: options?.silentError ? prev.error : null,
        follow: options?.pauseFollow ? false : prev.follow,
        followStatus: options?.pauseFollow ? "Paused (manual)" : prev.followStatus,
      }));

      try {
        const res = await invoke<{ canonical_dir: string; entries: RemoteEntry[] }>("sftp_list", {
          paneId: backendPaneId,
          epoch,
          remoteDir: dir,
        });
        if (sftpSeqByPaneRef.current[key] !== reqSeq) {
          return "stale"; // Discard stale out-of-order response
        }
        updateSftpState(key, (prev) => ({
          ...prev,
          path: res.canonical_dir,
          pathInput: res.canonical_dir,
          entries: res.entries,
          loading: false,
          error: null,
          initialized: true,
        }));
        return "ok";
      } catch (e) {
        if (sftpSeqByPaneRef.current[key] !== reqSeq) {
          return "stale";
        }
        updateSftpState(key, (prev) => ({
          ...prev,
          loading: false,
          error: options?.silentError ? prev.error : String(e),
        }));
        return "error";
      }
    },
    [updateSftpState]
  );

  // P1-2 & H14: Strict OSC 7 host verification & per-pane isolation
  osc7CallbackRef.current = (uiPaneId: string, oscHost: string, oscPath: string) => {
    const st = statsMap[uiPaneId];
    if (!st || st.kind !== "ssh" || st.backendPaneId <= 0 || !st.sshInfo?.sftpReady) return;
    const key = sftpKeyOf(st.backendPaneId, st.epoch);
    const paneSftp = sftpByPane[key] ?? DEFAULT_SFTP_STATE;
    if (!paneSftp.follow) return;

    if (!osc7HostMatches(oscHost, st.sshInfo.host)) {
      updateSftpState(key, (prev) => ({
        ...prev,
        follow: false,
        followStatus: `Paused (host mismatch: ${oscHost || "empty"})`,
      }));
      return;
    }
    if (oscPath === paneSftp.path) return;
    void loadSftpDir(st.backendPaneId, st.epoch, oscPath, { silentError: true }).then((status) => {
      if (status === "stale") return;
      updateSftpState(key, (prev) => ({
        ...prev,
        follow: status === "ok" ? prev.follow : false,
        followStatus: status === "ok" ? `OSC 7: ${oscPath}` : "Paused (OSC 7 path unreadable)",
      }));
    });
  };

  // Initialize SFTP directory once per (backendPaneId, epoch) when focusing a connected SSH pane
  useEffect(() => {
    if (activeStats?.kind === "ssh" && activeStats.backendPaneId > 0 && activeSsh?.sftpReady) {
      setSidebarMode("sftp");
      const key = sftpKeyOf(activeStats.backendPaneId, activeStats.epoch);
      if (!sftpByPane[key]?.initialized && !sftpByPane[key]?.loading) {
        void loadSftpDir(
          activeStats.backendPaneId,
          activeStats.epoch,
          activeSsh.initialRemoteDir || "."
        );
      }
    }
  }, [
    activeStats?.kind,
    activeStats?.backendPaneId,
    activeStats?.epoch,
    activeSsh?.sftpReady,
    activeSsh?.initialRemoteDir,
    sftpByPane,
    loadSftpDir,
  ]);

  // P0-2: Native Finder drag-and-drop via backend-issued one-shot grants (zero arbitrary path IPC)
  const uploadTargetRef = useRef<{
    ready: boolean;
    paneId: number;
    epoch: number;
    remoteDir: string;
  }>({ ready: false, paneId: 0, epoch: 0, remoteDir: "/" });
  uploadTargetRef.current = {
    ready: Boolean(
      activeStats?.kind === "ssh" && activeSsh?.sftpReady && activeStats.backendPaneId > 0
    ),
    paneId: activeStats?.backendPaneId ?? 0,
    epoch: activeStats?.epoch ?? 0,
    remoteDir: activeSftpState.path,
  };

  useEffect(() => {
    const unlistenHover = listen<boolean>("harborterm://native-drop-hover", (ev) => {
      setDragHovering(ev.payload && uploadTargetRef.current.ready);
    });
    const unlistenGrants = listen<LocalFileGrant[]>("harborterm://native-drop-grants", async (ev) => {
      setDragHovering(false);
      const target = uploadTargetRef.current;
      if (!target.ready || ev.payload.length === 0) return;
      const key = sftpKeyOf(target.paneId, target.epoch);
      updateSftpState(key, (prev) => ({ ...prev, error: null }));
      for (const grant of ev.payload) {
        try {
          await invoke("sftp_upload", {
            paneId: target.paneId,
            epoch: target.epoch,
            grantId: grant.grant_id,
            remoteDir: target.remoteDir,
          });
        } catch (e) {
          updateSftpState(key, (prev) => ({ ...prev, error: `Upload failed: ${String(e)}` }));
          break;
        }
      }
      await loadSftpDir(target.paneId, target.epoch, target.remoteDir);
    });
    return () => {
      void unlistenHover.then((f) => f());
      void unlistenGrants.then((f) => f());
    };
  }, [loadSftpDir, updateSftpState]);

  const createLocalTab = useCallback(() => {
    const tabId = nextId("tab");
    const paneId = nextId("pane");
    setTabs((prev) => [
      ...prev,
      {
        id: tabId,
        title: `Local zsh ${prev.length + 1}`,
        root: {
          type: "pane",
          pane: { id: paneId, title: `Local zsh ${prev.length + 1}`, kind: "local" },
        },
        activePaneId: paneId,
      },
    ]);
    setActiveTabId(tabId);
  }, []);

  const openSshTab = useCallback((profile: SshProfile, secret?: string, jumpSecret?: string) => {
    const tabId = nextId("tab");
    const paneId = nextId("pane");
    const title = profile.name || `${profile.username}@${profile.host}`;
    const spec: SshConnectSpec = {
      profile_id: profile.id,
      displayLabel: `${profile.username}@${profile.host}:${profile.port}`,
      secret,
      jump_secret: jumpSecret,
    };
    setTabs((prev) => [
      ...prev,
      {
        id: tabId,
        title,
        root: { type: "pane", pane: { id: paneId, title, kind: "ssh", sshSpec: spec } },
        activePaneId: paneId,
      },
    ]);
    setActiveTabId(tabId);
  }, []);

  const openSshInSplit = useCallback(
    (profile: SshProfile, secret?: string, jumpSecret?: string) => {
      const paneId = nextId("pane");
      const splitId = nextId("split");
      const title = profile.name || `${profile.username}@${profile.host}`;
      const spec: SshConnectSpec = {
        profile_id: profile.id,
        displayLabel: `${profile.username}@${profile.host}:${profile.port}`,
        secret,
        jump_secret: jumpSecret,
      };
      const newPane: PaneDescriptor = { id: paneId, title, kind: "ssh", sshSpec: spec };
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== activeTabId) return tab;
          if (countPanes(tab.root) >= 16) return tab;
          return {
            ...tab,
            root: splitPaneInTree(tab.root, tab.activePaneId, "horizontal", newPane, splitId),
            activePaneId: paneId,
          };
        })
      );
    },
    [activeTabId]
  );

  const splitPane = useCallback(
    (tabId: string, targetPaneId: string, direction: SplitDirection) => {
      const paneId = nextId("pane");
      const splitId = nextId("split");
      const newPane: PaneDescriptor = { id: paneId, title: "Local zsh", kind: "local" };
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId) return tab;
          if (countPanes(tab.root) >= 16) return tab;
          return {
            ...tab,
            root: splitPaneInTree(tab.root, targetPaneId, direction, newPane, splitId),
            activePaneId: paneId,
          };
        })
      );
    },
    []
  );

  const splitActiveTab = useCallback(
    (direction: SplitDirection) => {
      if (!activeTab) return;
      splitPane(activeTab.id, activeTab.activePaneId, direction);
    },
    [activeTab, splitPane]
  );

  const closePaneInTab = useCallback(
    (tabId: string, paneToClose: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      const tab = tabs[idx];

      const closingStats = statsMap[paneToClose];
      controller.disposePane(paneToClose);
      setStatsMap((prev) => {
        const next = { ...prev };
        delete next[paneToClose];
        return next;
      });
      if (closingStats && closingStats.backendPaneId > 0) {
        const key = sftpKeyOf(closingStats.backendPaneId, closingStats.epoch);
        setSftpByPane((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }

      const remainingRoot = removePaneFromTree(tab.root, paneToClose);
      if (remainingRoot) {
        const nextActive =
          tab.activePaneId === paneToClose ? findFirstPaneId(remainingRoot) : tab.activePaneId;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id ? { ...t, root: remainingRoot, activePaneId: nextActive } : t
          )
        );
        return;
      }

      if (tabs.length === 1) {
        const freshId = nextId("pane");
        setTabs([
          {
            ...tab,
            title: "Local zsh",
            root: { type: "pane", pane: { id: freshId, title: "Local zsh", kind: "local" } },
            activePaneId: freshId,
          },
        ]);
        return;
      }

      const nextTabs = tabs.filter((t) => t.id !== tab.id);
      const fallbackTab = nextTabs[Math.max(0, idx - 1)];
      setTabs(nextTabs);
      setActiveTabId(fallbackTab.id);
    },
    [controller, statsMap, tabs]
  );

  const closeActivePane = useCallback(() => {
    if (!activeTab) return;
    closePaneInTab(activeTab.id, activeTab.activePaneId);
  }, [activeTab, closePaneInTab]);

  const closeTabById = useCallback(
    (tabId: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      const tab = tabs[idx];
      const panesInTab = collectPanes(tab.root);

      const sftpKeysToDelete: string[] = [];
      for (const p of panesInTab) {
        const st = statsMap[p.id];
        if (st && st.backendPaneId > 0) {
          sftpKeysToDelete.push(sftpKeyOf(st.backendPaneId, st.epoch));
        }
        controller.disposePane(p.id);
      }
      setStatsMap((prev) => {
        const next = { ...prev };
        for (const p of panesInTab) delete next[p.id];
        return next;
      });
      if (sftpKeysToDelete.length > 0) {
        setSftpByPane((prev) => {
          const next = { ...prev };
          for (const k of sftpKeysToDelete) delete next[k];
          return next;
        });
      }

      if (tabs.length === 1) {
        const freshId = nextId("pane");
        setTabs([
          {
            ...tab,
            title: "Local zsh",
            root: { type: "pane", pane: { id: freshId, title: "Local zsh", kind: "local" } },
            activePaneId: freshId,
          },
        ]);
        return;
      }

      const nextTabs = tabs.filter((t) => t.id !== tab.id);
      setTabs(nextTabs);
      if (activeTabId === tab.id) {
        const fallbackTab = nextTabs[Math.max(0, idx - 1)];
        setActiveTabId(fallbackTab.id);
      }
    },
    [activeTabId, controller, statsMap, tabs]
  );

  const openFindBar = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    if (activePaneId) {
      controller.clearSearch(activePaneId);
      controller.focusPane(activePaneId);
    }
  }, [activePaneId, controller]);

  const toggleActiveTabBroadcast = useCallback(() => {
    // H02 (P0): Cross-pane raw keystroke broadcast is disabled in V1 to prevent
    // leaking hidden-echo credentials to non-target panes.
    setBroadcastByTab({});
  }, []);

  const switchRelativeTab = useCallback(
    (delta: number) => {
      if (tabs.length <= 1 || !activeTab) return;
      const idx = tabs.findIndex((t) => t.id === activeTab.id);
      if (idx === -1) return;
      const nextIdx = (idx + delta + tabs.length) % tabs.length;
      setActiveTabId(tabs[nextIdx].id);
    },
    [activeTab, tabs]
  );

  const menuRef = useRef<Record<string, () => void>>({});
  menuRef.current = {
    "new-tab": createLocalTab,
    "new-ssh": () => {
      setSidebarOpen(true);
      setSidebarMode("sessions");
      setShowNewProfile(true);
    },
    "import-ssh-config": () => {
      setSidebarOpen(true);
      setSidebarMode("sessions");
      void handleImportSshConfig();
    },
    "reconnect-ssh": () => {
      void handleReconnectActiveSsh();
    },
    "split-horizontal": () => splitActiveTab("horizontal"),
    "split-vertical": () => splitActiveTab("vertical"),
    "close-pane": closeActivePane,
    "clear-terminal": () => {
      if (activePaneId) controller.clearTerminal(activePaneId);
    },
    "find-terminal": openFindBar,
    "command-palette": () => setPaletteOpen((v) => !v),
    "toggle-history": () => setHistoryDrawerOpen((v) => !v),
    "prev-tab": () => switchRelativeTab(-1),
    "next-tab": () => switchRelativeTab(1),
    "focus-sessions": () => {
      setSidebarOpen(true);
      setSidebarMode("sessions");
    },
    "focus-sftp": () => {
      setSidebarOpen(true);
      setSidebarMode("sftp");
    },
    "toggle-sidebar": () => setSidebarOpen((v) => !v),
    "toggle-resources": () =>
      setSettings((prev) => ({ ...prev, showResourceMonitor: !prev.showResourceMonitor })),
    "toggle-broadcast": toggleActiveTabBroadcast,
    "open-tunnels": () => {
      setTunnelError(null);
      void refreshActiveTunnels();
      setTunnelsOpen(true);
    },
    "x11-diagnostics": () => {
      void invoke<X11ProbeStatus>("probe_x11_status")
        .then((res) => setX11Probe(res))
        .catch(() => {});
      setX11DiagOpen(true);
    },
    "open-settings": () => setSettingsOpen(true),
    "zoom-in": () => adjustFontSize(1),
    "zoom-out": () => adjustFontSize(-1),
    "zoom-reset": () => adjustFontSize("reset"),
  };

  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    void listen<string>("harborterm://menu-action", (event) => {
      menuRef.current[event.payload]?.();
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (paletteOpen) {
          e.preventDefault();
          setPaletteOpen(false);
          return;
        }
        if (resourcePopoverOpen) {
          e.preventDefault();
          setResourcePopoverOpen(false);
          return;
        }
        if (tunnelsOpen) {
          e.preventDefault();
          setTunnelsOpen(false);
          return;
        }
        if (x11DiagOpen) {
          e.preventDefault();
          setX11DiagOpen(false);
          return;
        }
        if (settingsOpen) {
          e.preventDefault();
          setSettingsOpen(false);
          return;
        }
        if (findOpen) {
          e.preventDefault();
          closeFindBar();
          return;
        }
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      const lower = e.key.toLowerCase();
      if (e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (lower === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.shiftKey && lower === "h") {
        e.preventDefault();
        setHistoryDrawerOpen((v) => !v);
      } else if (e.shiftKey && (e.key === "[" || e.key === "{")) {
        e.preventDefault();
        switchRelativeTab(-1);
      } else if (e.shiftKey && (e.key === "]" || e.key === "}")) {
        e.preventDefault();
        switchRelativeTab(1);
      } else if (lower === "f") {
        e.preventDefault();
        openFindBar();
      } else if (e.key === ",") {
        e.preventDefault();
        setSettingsOpen((v) => !v);
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        adjustFontSize(1);
      } else if (e.key === "-") {
        e.preventDefault();
        adjustFontSize(-1);
      } else if (e.key === "0") {
        e.preventDefault();
        adjustFontSize("reset");
      } else if (e.key >= "1" && e.key <= "9") {
        const target = tabs[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          setActiveTabId(target.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    adjustFontSize,
    closeFindBar,
    findOpen,
    openFindBar,
    paletteOpen,
    resourcePopoverOpen,
    settingsOpen,
    switchRelativeTab,
    tabs,
    toggleActiveTabBroadcast,
    tunnelsOpen,
    x11DiagOpen,
  ]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!settings.multilinePasteGuard) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT") &&
        !target.classList.contains("xterm-helper-textarea")
      ) {
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text.includes("\n") || text.includes("\r")) {
        e.preventDefault();
        e.stopPropagation();
        setPendingPasteText(text);
      }
    };
    window.addEventListener("paste", onPaste, true);
    return () => window.removeEventListener("paste", onPaste, true);
  }, [settings.multilinePasteGuard]);

  useEffect(() => {
    return () => controller.disposeAll();
  }, [controller]);

  const handleSaveProfile = async () => {
    if (!draftHost.trim() || !draftUser.trim()) return;
    const profile: SshProfile = {
      id: `prof-${Date.now()}`,
      name: draftName.trim() || `${draftUser.trim()}@${draftHost.trim()}`,
      group_name: draftGroup.trim() || "Default",
      host: draftHost.trim(),
      port: Number(draftPort) || 22,
      username: draftUser.trim(),
      auth_method: draftAuth,
      key_path: draftAuth === "key_file" ? draftKeyPath.trim() || null : null,
      favorite: false,
      jump_profile_id: draftJumpId || null,
      forward_x11: draftForwardX11,
    };
    await invoke("upsert_profile", { profile });
    if (draftStartupCmd.trim()) {
      setStartupCommands((prev) => {
        const next = { ...prev, [profile.id]: draftStartupCmd.trim() };
        saveStartupCommands(next);
        return next;
      });
    }
    setDraftStartupCmd("");
    setShowNewProfile(false);
    setDraftName("");
    setDraftGroup("Default");
    setDraftHost("");
    setDraftPort("22");
    setDraftUser("");
    setDraftKeyPath("");
    setDraftJumpId("");
    setDraftForwardX11(false);
    await reloadProfiles();
  };

  const handleImportSshConfig = async () => {
    try {
      const report = await invoke<SshConfigImportReport>("import_ssh_config", { path: null });
      await reloadProfiles();
      setImportNotice(
        `Imported ${report.imported.length} host(s). Skipped ${report.skipped_directives.length} unsafe/unsupported directive(s).`
      );
    } catch (e) {
      setImportNotice(`Import failed: ${String(e)}`);
    }
  };

  const handlePickKeyFile = async () => {
    const selected = await openDialog({ multiple: false, directory: false });
    if (typeof selected === "string") setDraftKeyPath(selected);
  };

  // P0-2 & P0-3: Upload via backend-authorized grant + frozen (paneId, epoch, remoteDir)
  const handleUploadFile = async () => {
    if (!activeStats || activeStats.kind !== "ssh" || activeStats.backendPaneId <= 0) return;
    const frozenPaneId = activeStats.backendPaneId;
    const frozenEpoch = activeStats.epoch;
    const frozenDir = activeSftpState.path;
    const key = sftpKeyOf(frozenPaneId, frozenEpoch);

    const grant = await invoke<LocalFileGrant | null>("pick_upload_file");
    if (!grant) return;
    updateSftpState(key, (prev) => ({ ...prev, error: null }));
    try {
      await invoke("sftp_upload", {
        paneId: frozenPaneId,
        epoch: frozenEpoch,
        grantId: grant.grant_id,
        remoteDir: frozenDir,
      });
      await loadSftpDir(frozenPaneId, frozenEpoch, frozenDir);
    } catch (e) {
      updateSftpState(key, (prev) => ({ ...prev, error: String(e) }));
    }
  };

  // P0-2 & P0-3: Download via backend-authorized grant + frozen (paneId, epoch, entryId)
  const handleDownloadEntry = async (entry: RemoteEntry) => {
    if (!activeStats || activeStats.kind !== "ssh" || activeStats.backendPaneId <= 0) return;
    const frozenPaneId = activeStats.backendPaneId;
    const frozenEpoch = activeStats.epoch;
    const key = sftpKeyOf(frozenPaneId, frozenEpoch);

    const grant = await invoke<LocalFileGrant | null>("pick_download_path", {
      defaultName: entry.display_name,
    });
    if (!grant) return;
    updateSftpState(key, (prev) => ({ ...prev, error: null }));
    try {
      await invoke("sftp_download", {
        paneId: frozenPaneId,
        epoch: frozenEpoch,
        entryId: entry.entry_id,
        grantId: grant.grant_id,
      });
    } catch (e) {
      updateSftpState(key, (prev) => ({ ...prev, error: String(e) }));
    }
  };

  const handleAnswerHostKey = async (answer: "accept_and_save" | "accept_once" | "reject") => {
    if (!hostKeyPrompt) return;
    const cid = hostKeyPrompt.challenge_id;
    setHostKeyQueue((prev) => prev.slice(1));
    await invoke("answer_host_key", { challengeId: cid, answer }).catch(() => {});
  };

  const handleAnswerKbd = async (submit: boolean) => {
    if (!kbdChallenge) return;
    const cid = kbdChallenge.challenge_id;
    const ans = submit ? kbdAnswers : null;
    setKbdQueue((prev) => {
      const rest = prev.slice(1);
      setKbdAnswers(rest[0] ? rest[0].prompts.map(() => "") : []);
      return rest;
    });
    await invoke("answer_kbd_interactive", { challengeId: cid, answers: ans }).catch(() => {});
  };

  const handleOpenForEdit = async (entry: RemoteEntry) => {
    if (!activeStats || activeStats.kind !== "ssh" || activeStats.backendPaneId <= 0) return;
    const frozenPaneId = activeStats.backendPaneId;
    const frozenEpoch = activeStats.epoch;
    const key = sftpKeyOf(frozenPaneId, frozenEpoch);
    updateSftpState(key, (prev) => ({ ...prev, error: null }));
    setEditNotice(null);
    try {
      const handle = await invoke<RemoteEditHandle>("sftp_open_for_edit", {
        paneId: frozenPaneId,
        epoch: frozenEpoch,
        entryId: entry.entry_id,
      });
      setActiveEdits((prev) => [...prev, handle]);
      setEditNotice(`Opened ${handle.display_name} locally. Click "Save Back" after editing.`);
    } catch (e) {
      updateSftpState(key, (prev) => ({ ...prev, error: String(e) }));
    }
  };

  const handleSaveEdit = async (handle: RemoteEditHandle, forceOverwrite = false) => {
    const key = sftpKeyOf(handle.pane_id, handle.epoch);
    updateSftpState(key, (prev) => ({ ...prev, error: null }));
    setEditNotice(null);
    try {
      const res = await invoke<SaveEditOutcome>("sftp_save_edited", {
        paneId: handle.pane_id,
        epoch: handle.epoch,
        editId: handle.edit_id,
        forceOverwrite,
      });
      if (res.status === "no_changes") {
        setEditNotice(`No local changes detected in ${handle.display_name}.`);
      } else if (res.status === "saved") {
        setEditNotice(
          `Saved ${handle.display_name} (${formatBytes(res.bytes_written)}) via atomic posix-rename.`
        );
        const curPath = sftpByPane[key]?.path;
        if (curPath) {
          await loadSftpDir(handle.pane_id, handle.epoch, curPath);
        }
      } else if (res.status === "commit_outcome_unknown") {
        updateSftpState(key, (prev) => ({
          ...prev,
          error: `COMMIT_OUTCOME_UNKNOWN (${res.reason}). Local copy preserved at ${res.local_path}; recovery record: ${res.recovery_file}`,
        }));
      }
    } catch (e) {
      const msg = String(e);
      // H14: Match exact structured error code prefix instead of loose substring
      if (!forceOverwrite && msg.startsWith("REMOTE_MODIFIED_CONFLICT:")) {
        setEditConflict({ handle, message: msg });
      } else {
        updateSftpState(key, (prev) => ({ ...prev, error: msg }));
      }
    }
  };

  const handleDiscardEdit = async (handle: RemoteEditHandle) => {
    const key = sftpKeyOf(handle.pane_id, handle.epoch);
    try {
      await invoke("sftp_discard_edit", {
        paneId: handle.pane_id,
        epoch: handle.epoch,
        editId: handle.edit_id,
      });
      // H12-B: Remove only after backend confirms cleanup, matching the full (pane_id, epoch, edit_id) tuple
      setActiveEdits((prev) =>
        prev.filter(
          (e) =>
            !(
              e.pane_id === handle.pane_id &&
              e.epoch === handle.epoch &&
              e.edit_id === handle.edit_id
            )
        )
      );
    } catch (e) {
      updateSftpState(key, (prev) => ({ ...prev, error: String(e) }));
    }
  };

  // P0-3: Execute mkdir/rename/delete strictly against the frozen (paneId, epoch, remoteDir)
  const handleConfirmSftpAction = async () => {
    if (!sftpAction) return;
    const action = sftpAction;
    setSftpAction(null);
    const key = sftpKeyOf(action.paneId, action.epoch);
    updateSftpState(key, (prev) => ({ ...prev, error: null }));
    try {
      if (action.kind === "mkdir") {
        await invoke("sftp_mkdir", {
          paneId: action.paneId,
          epoch: action.epoch,
          remoteDir: action.remoteDir,
          name: action.value,
        });
      } else if (action.kind === "rename") {
        await invoke("sftp_rename", {
          paneId: action.paneId,
          epoch: action.epoch,
          entryId: action.entry.entry_id,
          newName: action.value,
        });
      } else if (action.kind === "delete") {
        await invoke("sftp_delete", {
          paneId: action.paneId,
          epoch: action.epoch,
          entryId: action.entry.entry_id,
        });
      }
      await loadSftpDir(action.paneId, action.epoch, action.remoteDir);
    } catch (e) {
      updateSftpState(key, (prev) => ({ ...prev, error: String(e) }));
    }
  };

  const handleReconnectActiveSsh = useCallback(() => {
    if (!activeTab || !activePaneId) return;
    const findPane = (node: SplitNode): PaneDescriptor | null => {
      if (node.type === "pane") return node.pane.id === activePaneId ? node.pane : null;
      return findPane(node.first) ?? findPane(node.second);
    };
    const current = findPane(activeTab.root);
    if (!current || current.kind !== "ssh" || !current.sshSpec) return;

    const freshId = nextId("pane");
    const freshPane: PaneDescriptor = {
      ...current,
      id: freshId,
      sshSpec: {
        profile_id: current.sshSpec.profile_id,
        displayLabel: current.sshSpec.displayLabel,
      },
    };
    const replaceNode = (node: SplitNode): SplitNode => {
      if (node.type === "pane") {
        return node.pane.id === activePaneId ? { type: "pane", pane: freshPane } : node;
      }
      return { ...node, first: replaceNode(node.first), second: replaceNode(node.second) };
    };

    controller.disposePane(activePaneId);
    setStatsMap((prev) => {
      const next = { ...prev };
      delete next[activePaneId];
      return next;
    });
    setTabs((prev) =>
      prev.map((t) =>
        t.id === activeTab.id ? { ...t, root: replaceNode(t.root), activePaneId: freshId } : t
      )
    );
  }, [activePaneId, activeTab, controller]);

  const profileById = useMemo(() => {
    const m = new Map<string, SshProfile>();
    for (const p of profiles) m.set(p.id, p);
    return m;
  }, [profiles]);

  const filteredProfiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.host.toLowerCase().includes(q) ||
        p.username.toLowerCase().includes(q) ||
        p.group_name.toLowerCase().includes(q)
    );
  }, [profiles, searchQuery]);

  const groupedProfiles = useMemo(() => {
    const sections: { title: string; items: SshProfile[] }[] = [];
    const favs = filteredProfiles.filter((p) => p.favorite);
    if (favs.length > 0) sections.push({ title: "★ Favorites", items: favs });

    const byGroup = new Map<string, SshProfile[]>();
    for (const p of filteredProfiles) {
      const g = p.group_name || "Default";
      const list = byGroup.get(g) ?? [];
      list.push(p);
      byGroup.set(g, list);
    }
    for (const [title, items] of byGroup.entries()) {
      sections.push({ title, items });
    }
    return sections;
  }, [filteredProfiles]);

  const triggerProfileConnect = async (
    p: SshProfile,
    mode: "tab" | "split" = "tab",
    forceSecretPrompt = false
  ) => {
    const jumpProfile = p.jump_profile_id ? profileById.get(p.jump_profile_id) : undefined;
    let targetHasSaved = false;
    let jumpHasSaved = false;
    if (p.auth_method === "password" || p.auth_method === "key_file") {
      targetHasSaved = await invoke<boolean>("has_profile_secret", { profileId: p.id }).catch(
        () => false
      );
    }
    if (jumpProfile && (jumpProfile.auth_method === "password" || jumpProfile.auth_method === "key_file")) {
      jumpHasSaved = await invoke<boolean>("has_profile_secret", {
        profileId: jumpProfile.id,
      }).catch(() => false);
    }
    const needsSecret =
      forceSecretPrompt ||
      (p.auth_method === "password" && !targetHasSaved) ||
      (jumpProfile?.auth_method === "password" && !jumpHasSaved);
    if (needsSecret) {
      setConnectPromptProfile(p);
      setConnectPromptMode(mode);
      setConnectSecret("");
      setConnectJumpSecret("");
      setSaveToKeychain(false);
    } else if (mode === "split") {
      openSshInSplit(p);
    } else {
      openSshTab(p);
    }
  };

  const parentDir = (dir: string) => {
    if (dir === "/" || !dir) return "/";
    const trimmed = dir.endsWith("/") ? dir.slice(0, -1) : dir;
    const idx = trimmed.lastIndexOf("/");
    return idx <= 0 ? "/" : trimmed.slice(0, idx);
  };

  const activeTabPaneCount = activeTab ? countPanes(activeTab.root) : 1;
  const activeTabBroadcast = Boolean(
    activeTab && activeTabPaneCount > 1 && broadcastByTab[activeTab.id]
  );
  const activeSessionKey =
    activeStats?.kind === "ssh" && activeSsh
      ? `${activeSsh.username}@${activeSsh.host}:${activeSsh.port}`
      : "local";

  const handleSidebarResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    setSidebarDragging(true);
    let latestWidth = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      latestWidth = Math.max(200, Math.min(420, Math.round(ev.clientX)));
      setSidebarWidth(latestWidth);
    };
    const onUp = () => {
      setSidebarDragging(false);
      setSettings((prev) => ({ ...prev, sidebarWidth: latestWidth }));
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleFillCommand = (cmd: string) => {
    if (!activePaneId) return;
    // H02 / CH07: Refuse control chars / newlines so fill can NEVER auto-execute
    const safe = sanitizeCommandForFill(cmd);
    if (!safe) return;
    controller.sendRawInput(activePaneId, safe);
    controller.focusPane(activePaneId);
  };

  const handleRunCommand = (cmd: string) => {
    if (!activePaneId) return;
    const safe = sanitizeCommandForFill(cmd);
    if (!safe) return;
    controller.sendRawInput(activePaneId, `${safe}\r`);
    controller.focusPane(activePaneId);
    setHistoryEntries((prev) =>
      recordHistoryCommand(prev, safe, activeSessionKey, activeTab?.title ?? activeSessionKey, activePaneId)
    );
  };

  const handleCopyRemoteIntegration = (shell: "bash" | "zsh") => {
    const snippet =
      shell === "zsh" ? REMOTE_ZSH_INTEGRATION_SNIPPET : REMOTE_BASH_INTEGRATION_SNIPPET;
    void invoke("clipboard_write_text", { text: snippet }).catch(() =>
      navigator.clipboard.writeText(snippet).catch(() => {})
    );
  };

  const handlePinToSnippet = (cmd: string) => {
    setSnippets((prev) => {
      if (prev.some((s) => s.command === cmd)) return prev;
      const next: SnippetEntry[] = [
        { id: `snip-${Date.now()}`, label: cmd.slice(0, 32), command: cmd },
        ...prev,
      ];
      saveSnippets(next);
      return next;
    });
  };

  const handleAddSnippet = (label: string, command: string) => {
    setSnippets((prev) => {
      const next: SnippetEntry[] = [
        { id: `snip-${Date.now()}`, label, command },
        ...prev,
      ];
      saveSnippets(next);
      return next;
    });
  };

  const handleDeleteSnippet = (id: string) => {
    setSnippets((prev) => {
      const next = prev.filter((s) => s.id !== id);
      saveSnippets(next);
      return next;
    });
  };

  const handleClearHistory = () => {
    setHistoryEntries([]);
    clearLegacyPersistedHistory();
  };

  const paletteProfiles: PaletteProfile[] = profiles.map((p) => ({
    id: p.id,
    name: p.name,
    host: p.host,
    port: p.port,
    username: p.username,
    jumpName: p.jump_profile_id ? profileById.get(p.jump_profile_id)?.name : undefined,
  }));

  const paletteActions: PaletteAction[] = [
    { id: "new-local", label: "新建本地终端标签", shortcut: "⌘T", run: createLocalTab },
    { id: "split-h", label: "左右分屏", shortcut: "⌘D", run: () => splitActiveTab("horizontal") },
    { id: "split-v", label: "上下分屏", shortcut: "⇧⌘D", run: () => splitActiveTab("vertical") },
    {
      id: "toggle-hist",
      label: historyDrawerOpen ? "隐藏历史命令与片段抽屉" : "打开历史命令与片段抽屉",
      shortcut: "⇧⌘H",
      run: () => setHistoryDrawerOpen((v) => !v),
    },
    {
      id: "toggle-sidebar",
      label: sidebarOpen ? "隐藏左侧边栏" : "显示左侧边栏",
      shortcut: "⌘\\",
      run: () => setSidebarOpen((v) => !v),
    },
    {
      id: "toggle-res",
      label: settings.showResourceMonitor ? "隐藏底部远程资源监控" : "显示底部远程资源监控",
      run: () =>
        setSettings((prev) => ({ ...prev, showResourceMonitor: !prev.showResourceMonitor })),
    },
    { id: "find", label: "在终端中查找", shortcut: "⌘F", run: openFindBar },
    {
      id: "clear",
      label: "清空当前终端屏幕",
      run: () => {
        if (activePaneId) controller.clearTerminal(activePaneId);
      },
    },
    {
      id: "tunnels",
      label: "SSH 端口转发 (Local Port Forwarding / Tunneling)",
      run: () => {
        setTunnelError(null);
        void refreshActiveTunnels();
        setTunnelsOpen(true);
      },
    },
    { id: "settings", label: "打开偏好设置", shortcut: "⌘,", run: () => setSettingsOpen(true) },
  ];

  const visibleSftpEntries = activeSftpState.entries.filter(
    (e) => showHiddenFiles || !e.display_name.startsWith(".")
  );

  const promptJumpProfile = connectPromptProfile?.jump_profile_id
    ? profileById.get(connectPromptProfile.jump_profile_id)
    : undefined;

  return (
    <div className="app-shell">
      <header className="titlebar" data-tauri-drag-region="deep">
        <div className="traffic-light-spacer" data-tauri-drag-region />
        <button
          className={`tb-icon-btn ${sidebarOpen ? "active" : ""}`}
          title="切换左侧边栏 (⌘\)"
          onClick={() => setSidebarOpen((v) => !v)}
        >
          <IconSidebar size={15} />
        </button>
        <div className="tab-strip" data-tauri-drag-region>
          {tabs.map((tab) => {
            const paneTotal = countPanes(tab.root);
            const tabActiveStats = statsMap[tab.activePaneId];
            const activeDesc = collectPanes(tab.root).find((p) => p.id === tab.activePaneId);
            const tabCustomColor = activeDesc?.sshSpec?.profile_id
              ? sessionColors[activeDesc.sshSpec.profile_id]
              : undefined;
            const dotClass =
              tabActiveStats?.error
                ? "err"
                : tabActiveStats?.kind === "ssh"
                ? "ssh"
                : "";
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={tab.id === activeTab?.id}
                className={`tab-item ${tab.id === activeTab?.id ? "tab-active" : ""}`}
                style={
                  tab.id === activeTab?.id && tabCustomColor
                    ? { borderTop: `2px solid ${tabCustomColor}` }
                    : undefined
                }
                onClick={() => setActiveTabId(tab.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTabById(tab.id);
                  }
                }}
              >
                <span
                  className={`tab-dot ${dotClass}`}
                  style={
                    !tabActiveStats?.error && tabCustomColor
                      ? { background: tabCustomColor, opacity: 1 }
                      : undefined
                  }
                />
                <span className="tab-label">
                  {tab.title}
                  {paneTotal > 1 ? ` (${paneTotal})` : ""}
                </span>
                <button
                  className="tab-close-btn"
                  title="关闭标签 (⌘W)"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTabById(tab.id);
                  }}
                >
                  <IconClose size={11} />
                </button>
              </div>
            );
          })}
          <button className="tb-icon-btn" title="新建本地终端 (⌘T)" onClick={createLocalTab}>
            <IconPlus size={14} />
          </button>
        </div>
        <div className="tb-actions">
          <button className="tb-icon-btn" onClick={openFindBar} title="页内搜索 (⌘F)">
            <IconSearch size={15} />
          </button>
          <button
            className="tb-icon-btn"
            onClick={() => splitActiveTab("horizontal")}
            title="左右分屏 (⌘D)"
          >
            <IconSplitH size={15} />
          </button>
          <button
            className="tb-icon-btn"
            onClick={() => splitActiveTab("vertical")}
            title="上下分屏 (⇧⌘D)"
          >
            <IconSplitV size={15} />
          </button>
          <button
            className={`tb-icon-btn ${historyDrawerOpen ? "active" : ""}`}
            onClick={() => setHistoryDrawerOpen((v) => !v)}
            title="历史命令与常用片段 (⇧⌘H)"
          >
            <IconHistory size={15} />
          </button>
          <button
            className="tb-icon-btn"
            onClick={() => setSettingsOpen(true)}
            title="偏好设置 (⌘,)"
          >
            <IconGear size={15} />
          </button>
        </div>
      </header>

      <div className="workspace">
        {sidebarOpen && (
          <>
            <aside className="sidebar" style={{ width: sidebarWidth }}>
              <div className="segmented-wrap">
                <div className="segmented-control">
                  <button
                    className={`seg-btn ${sidebarMode === "sessions" ? "active" : ""}`}
                    onClick={() => setSidebarMode("sessions")}
                  >
                    Sessions
                  </button>
                  <button
                    className={`seg-btn ${sidebarMode === "sftp" ? "active" : ""}`}
                    onClick={() => setSidebarMode("sftp")}
                  >
                    <span>SFTP</span>
                    {activeSsh?.sftpReady && <span className="sftp-ready-dot" />}
                  </button>
                </div>
              </div>

            {sidebarMode === "sessions" ? (
              <div className="sidebar-panel">
                <div className="panel-toolbar">
                  <input
                    className="input-sm"
                    placeholder="搜索会话 (⌘K)..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <button
                    className="tb-icon-btn"
                    title="新建 SSH 会话"
                    onClick={() => setShowNewProfile((v) => !v)}
                  >
                    <IconPlus size={14} />
                  </button>
                  <button
                    className="tb-icon-btn"
                    title="安全导入 ~/.ssh/config"
                    onClick={() => void handleImportSshConfig()}
                  >
                    <IconDownload size={14} />
                  </button>
                </div>

                {importNotice && (
                  <div className="info-banner">
                    <span>{importNotice}</span>
                    <button className="icon-btn" onClick={() => setImportNotice(null)}>
                      ×
                    </button>
                  </div>
                )}

                {showNewProfile && (
                  <div className="profile-form">
                    <div className="form-row">
                      <input
                        className="input-sm"
                        placeholder="Display Name"
                        value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                      />
                      <input
                        className="input-sm"
                        placeholder="Group"
                        value={draftGroup}
                        onChange={(e) => setDraftGroup(e.target.value)}
                      />
                    </div>
                    <div className="form-row">
                      <input
                        className="input-sm"
                        placeholder="Host / IP"
                        value={draftHost}
                        onChange={(e) => setDraftHost(e.target.value)}
                      />
                      <input
                        className="input-sm port-input"
                        placeholder="22"
                        value={draftPort}
                        onChange={(e) => setDraftPort(e.target.value)}
                      />
                    </div>
                    <input
                      className="input-sm"
                      placeholder="Username"
                      value={draftUser}
                      onChange={(e) => setDraftUser(e.target.value)}
                    />
                    <select
                      className="input-sm"
                      value={draftAuth}
                      onChange={(e) => setDraftAuth(e.target.value as AuthMethodKind)}
                    >
                      <option value="key_file">Private Key File</option>
                      <option value="password">Password</option>
                      <option value="agent">SSH Agent</option>
                    </select>
                    {draftAuth === "key_file" && (
                      <div className="form-row">
                        <input
                          className="input-sm"
                          placeholder="/path/to/id_ed25519"
                          value={draftKeyPath}
                          onChange={(e) => setDraftKeyPath(e.target.value)}
                        />
                        <button className="tb-btn" onClick={handlePickKeyFile}>
                          Browse
                        </button>
                      </div>
                    )}
                    <select
                      className="input-sm"
                      value={draftJumpId}
                      onChange={(e) => setDraftJumpId(e.target.value)}
                    >
                      <option value="">Direct (No ProxyJump)</option>
                      {profiles.map((jp) => (
                        <option key={jp.id} value={jp.id}>
                          Via Jump: {jp.name} ({jp.host})
                        </option>
                      ))}
                    </select>
                    <input
                      className="input-sm"
                      placeholder="Startup Command（可选，如 wsl）"
                      value={draftStartupCmd}
                      onChange={(e) => setDraftStartupCmd(e.target.value)}
                    />
                    <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                      <input
                        type="checkbox"
                        checked={draftForwardX11}
                        onChange={(e) => setDraftForwardX11(e.target.checked)}
                      />
                      Forward X11 (Linux GUI / EDA)
                    </label>
                    {draftForwardX11 && x11Probe && (
                      <div className="follow-status" title={x11Probe.note}>
                        {x11Probe.available ? "✓ " : "⚠ "}
                        {x11Probe.note}
                      </div>
                    )}
                    <div className="form-row">
                      <button className="tb-btn btn-primary" onClick={handleSaveProfile}>
                        Save
                      </button>
                      <button className="tb-btn" onClick={() => setShowNewProfile(false)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div className="list-scroll">
                  {groupedProfiles.length === 0 ? (
                    <div className="empty-hint">
                      No SSH profiles yet. Click "+ SSH" or "Import" (~/.ssh/config).
                    </div>
                  ) : (
                    groupedProfiles.map((section) => {
                      const collapsed = Boolean(collapsedGroups[section.title]);
                      return (
                        <div key={section.title}>
                          <button
                            className="group-header"
                            onClick={() =>
                              setCollapsedGroups((prev) => ({
                                ...prev,
                                [section.title]: !prev[section.title],
                              }))
                            }
                          >
                            <span>
                              {collapsed ? "▸" : "▾"} {section.title}
                            </span>
                            <span>{section.items.length}</span>
                          </button>
                          {!collapsed &&
                            section.items.map((p) => {
                              const jp = p.jump_profile_id ? profileById.get(p.jump_profile_id) : undefined;
                              return (
                                <div key={`${section.title}-${p.id}`} className="session-row">
                                  <button
                                    className="session-color-dot"
                                    style={{
                                      background: sessionColors[p.id] ?? "var(--accent)",
                                    }}
                                    title="点击切换会话颜色标识"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      cycleProfileColor(p.id);
                                    }}
                                  />
                                  <button
                                    className={`icon-btn ${p.favorite ? "fav-on" : ""}`}
                                    title="Toggle Favorite"
                                    onClick={async () => {
                                      await invoke("toggle_favorite", { id: p.id });
                                      await reloadProfiles();
                                    }}
                                  >
                                    {p.favorite ? "★" : "☆"}
                                  </button>
                                  <button
                                    className="session-main"
                                    onClick={() => void triggerProfileConnect(p, "tab")}
                                  >
                                    <div className="session-name">
                                      <span>{p.name}</span>
                                      {jp && <span className="jump-badge">via {jp.name}</span>}
                                      {p.forward_x11 && <span className="jump-badge">X11</span>}
                                      {startupCommands[p.id]?.trim() && (
                                        <span
                                          className="jump-badge"
                                          title={`Startup: ${startupCommands[p.id]}`}
                                        >
                                          &gt;_
                                        </span>
                                      )}
                                    </div>
                                    <div className="session-sub">
                                      {p.username}@{p.host}:{p.port}
                                    </div>
                                  </button>
                                  <div className="hover-actions">
                                    <button
                                      className="icon-btn"
                                      title="设置登录后自动执行命令 (Startup Command)"
                                      onClick={() =>
                                        setEditingStartupProfile({
                                          profile: p,
                                          value: startupCommands[p.id] ?? "",
                                        })
                                      }
                                    >
                                      <IconEdit size={12} />
                                    </button>
                                    {(p.auth_method === "key_file" || p.auth_method === "password") && (
                                      <button
                                        className="icon-btn"
                                        title="使用密码 / 密钥口令连接"
                                        onClick={() => void triggerProfileConnect(p, "tab", true)}
                                      >
                                        <IconKey size={13} />
                                      </button>
                                    )}
                                    <button
                                      className="icon-btn"
                                      title="在分屏中打开"
                                      onClick={() => void triggerProfileConnect(p, "split")}
                                    >
                                      <IconSplitH size={13} />
                                    </button>
                                    <button
                                      className="icon-btn danger"
                                      title="删除会话配置"
                                      onClick={() => setPendingDeleteProfile(p)}
                                    >
                                      <IconTrash size={13} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div className="sidebar-panel">
                {activeStats?.kind === "ssh" && activeSsh && activeSftpKey ? (
                  <>
                    <div className="sftp-compact-head">
                      <div className="sftp-identity-row">
                        <div
                          className="sftp-host-pill"
                          title={`${activeSsh.username}@${activeSsh.host}:${activeSsh.port} · ${activeSsh.sftpStatusNote}`}
                        >
                          <span
                            className={`tab-dot ${activeSsh.sftpReady ? "ssh" : "err"}`}
                          />
                          <span className="sftp-host-text">
                            {activeSsh.username}@{activeSsh.host}:{activeSsh.port}
                          </span>
                        </div>
                        <div style={{ display: "flex", gap: 4, alignItems: "center", flexShrink: 0 }}>
                          {activeSsh.sftpReady && (
                            <button
                              className={`sftp-pill-btn ${activeSftpState.follow ? "on" : ""}`}
                              title={activeSftpState.followStatus}
                              onClick={() => {
                                const next = !activeSftpState.follow;
                                updateSftpState(activeSftpKey, (prev) => ({
                                  ...prev,
                                  follow: next,
                                  followStatus: next ? "OSC 7 Ready" : "Paused (manual)",
                                }));
                              }}
                            >
                              <IconLink size={11} />
                              <span>{activeSftpState.follow ? "跟随" : "暂停"}</span>
                            </button>
                          )}
                          <button
                            className="icon-btn"
                            title="重连当前 SSH 会话"
                            onClick={handleReconnectActiveSsh}
                          >
                            <IconRefresh size={13} />
                          </button>
                        </div>
                      </div>
                      {!activeSsh.sftpReady && (
                        <div className="follow-status">{activeSsh.sftpStatusNote}</div>
                      )}
                    </div>

                    {activeSsh.sftpReady && (
                      <>
                        <div className="panel-toolbar">
                          <button
                            className="tb-icon-btn"
                            title="上级目录"
                            onClick={() =>
                              void loadSftpDir(
                                activeStats.backendPaneId,
                                activeStats.epoch,
                                parentDir(activeSftpState.path),
                                { pauseFollow: true }
                              )
                            }
                          >
                            <IconUp size={13} />
                          </button>
                          <input
                            className="input-sm"
                            style={{ fontFamily: '"SF Mono", Menlo, monospace', fontSize: 11.5 }}
                            value={activeSftpState.pathInput}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateSftpState(activeSftpKey, (prev) => ({
                                ...prev,
                                pathInput: val,
                              }));
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                void loadSftpDir(
                                  activeStats.backendPaneId,
                                  activeStats.epoch,
                                  activeSftpState.pathInput,
                                  { pauseFollow: true }
                                );
                              }
                            }}
                          />
                          <button
                            className="tb-icon-btn"
                            title="刷新目录"
                            onClick={() =>
                              void loadSftpDir(
                                activeStats.backendPaneId,
                                activeStats.epoch,
                                activeSftpState.path
                              )
                            }
                          >
                            <IconRefresh size={13} />
                          </button>
                        </div>

                        <div className="panel-toolbar" style={{ justifyContent: "space-between" }}>
                          <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                            <button
                              className="tb-btn btn-primary"
                              onClick={() => void handleUploadFile()}
                            >
                              <IconUpload size={12} />
                              <span>上传</span>
                            </button>
                            <button
                              className="tb-btn"
                              title="新建远端文件夹"
                              onClick={() =>
                                setSftpAction({
                                  kind: "mkdir",
                                  paneId: activeStats.backendPaneId,
                                  epoch: activeStats.epoch,
                                  remoteDir: activeSftpState.path,
                                  host: activeSsh.host,
                                  value: "",
                                })
                              }
                            >
                              + 文件夹
                            </button>
                          </div>
                          <button
                            className={`sftp-pill-btn ${showHiddenFiles ? "on" : ""}`}
                            title="显示 / 隐藏点文件 (.*)"
                            onClick={() => setShowHiddenFiles((v) => !v)}
                            style={{ fontFamily: '"SF Mono", Menlo, monospace' }}
                          >
                            .*
                          </button>
                        </div>
                        {(transfersByPane[activeStats.backendPaneId]?.length ?? 0) > 1 && (
                          <button
                            className="tb-btn"
                            onClick={() =>
                              void invoke("sftp_cancel", {
                                paneId: activeStats.backendPaneId,
                                transferId: null,
                              })
                            }
                          >
                            Cancel All
                          </button>
                        )}

                        {(transfersByPane[activeStats.backendPaneId] ?? []).map((tx) => (
                          <div
                            key={tx.transfer_id}
                            className="transfer-bar"
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                            }}
                          >
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {tx.direction}: {tx.file_name} ({formatBytes(tx.bytes_transferred)})
                            </span>
                            <button
                              className="icon-btn"
                              title="Cancel this transfer"
                              onClick={() =>
                                void invoke("sftp_cancel", {
                                  paneId: activeStats.backendPaneId,
                                  transferId: tx.transfer_id,
                                })
                              }
                            >
                              ×
                            </button>
                          </div>
                        ))}
                        {editNotice && (
                          <div className="info-banner">
                            <span>{editNotice}</span>
                            <button className="icon-btn" onClick={() => setEditNotice(null)}>
                              ×
                            </button>
                          </div>
                        )}
                        {activeEdits
                          .filter(
                            (ed) =>
                              ed.pane_id === activeStats.backendPaneId &&
                              ed.epoch === activeStats.epoch
                          )
                          .map((ed) => (
                            <div key={ed.edit_id} className="info-banner">
                              <span style={{ wordBreak: "break-all" }}>
                                Editing: <strong>{ed.display_name}</strong>
                              </span>
                              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                                <button
                                  className="tb-btn btn-primary"
                                  onClick={() => void handleSaveEdit(ed, false)}
                                >
                                  Save Back
                                </button>
                                <button
                                  className="icon-btn"
                                  title="Discard local copy"
                                  onClick={() => void handleDiscardEdit(ed)}
                                >
                                  ×
                                </button>
                              </div>
                            </div>
                          ))}
                        {activeSftpState.error && (
                          <div className="error-box">
                            <span>{formatCleanError(activeSftpState.error)}</span>
                            <button
                              className="icon-btn"
                              onClick={() =>
                                updateSftpState(activeSftpKey, (prev) => ({ ...prev, error: null }))
                              }
                            >
                              <IconClose size={11} />
                            </button>
                          </div>
                        )}

                        <div className="list-scroll">
                          {activeSftpState.loading ? (
                            <div className="empty-hint">Loading directory...</div>
                          ) : visibleSftpEntries.length === 0 ? (
                            <div className="empty-hint">
                              {activeSftpState.entries.length > 0
                                ? "仅含隐藏文件（点击右上角 .* 显示）"
                                : "空目录"}
                            </div>
                          ) : (
                            visibleSftpEntries.map((entry) => (
                              <div key={entry.entry_id} className="file-row">
                                <button
                                  className="file-main"
                                  onClick={() => {
                                    if (entry.kind === "dir") {
                                      const next = activeSftpState.path.endsWith("/")
                                        ? `${activeSftpState.path}${entry.display_name}`
                                        : `${activeSftpState.path}/${entry.display_name}`;
                                      void loadSftpDir(
                                        activeStats.backendPaneId,
                                        activeStats.epoch,
                                        next,
                                        { pauseFollow: true }
                                      );
                                    }
                                  }}
                                >
                                  {entry.kind === "dir" ? (
                                    <IconFolder size={14} className="file-icon-dir" />
                                  ) : (
                                    <IconFile size={14} className="file-icon-file" />
                                  )}
                                  <span className="file-name" title={entry.display_name}>
                                    {entry.display_name}
                                  </span>
                                  <span className="file-size">
                                    {entry.kind === "dir" ? "" : formatBytes(entry.size)}
                                  </span>
                                </button>
                                <div className="hover-actions">
                                  {entry.kind !== "dir" && (
                                    <>
                                      {settings.remoteEditExplicitOverwrite && (
                                        <button
                                          className="icon-btn"
                                          title="本地编辑并原子回传 (M5)"
                                          onClick={() => void handleOpenForEdit(entry)}
                                        >
                                          <IconEdit size={12} />
                                        </button>
                                      )}
                                      <button
                                        className="icon-btn"
                                        title="下载"
                                        onClick={() => void handleDownloadEntry(entry)}
                                      >
                                        <IconDownload size={12} />
                                      </button>
                                    </>
                                  )}
                                  <button
                                    className="icon-btn"
                                    title="重命名"
                                    onClick={() =>
                                      setSftpAction({
                                        kind: "rename",
                                        paneId: activeStats.backendPaneId,
                                        epoch: activeStats.epoch,
                                        remoteDir: activeSftpState.path,
                                        host: activeSsh.host,
                                        entry,
                                        value: entry.display_name,
                                      })
                                    }
                                  >
                                    <IconEdit size={12} />
                                  </button>
                                  <button
                                    className="icon-btn danger"
                                    title="删除"
                                    onClick={() =>
                                      setSftpAction({
                                        kind: "delete",
                                        paneId: activeStats.backendPaneId,
                                        epoch: activeStats.epoch,
                                        remoteDir: activeSftpState.path,
                                        host: activeSsh.host,
                                        entry,
                                      })
                                    }
                                  >
                                    <IconTrash size={12} />
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="empty-hint">
                    切换到任意 SSH 会话标签即可自动联动 SFTP 文件浏览。
                  </div>
                )}
              </div>
            )}
          </aside>
          <div
            className={`sidebar-resizer ${sidebarDragging ? "dragging" : ""}`}
            title="拖拽调节侧边栏宽度"
            onMouseDown={handleSidebarResizeStart}
          />
          </>
        )}

        <main className="terminal-stage">
          {findOpen && (
            <div className="find-bar">
              <input
                ref={findInputRef}
                className="input-sm"
                placeholder="Find in terminal..."
                value={findQuery}
                onChange={(e) => {
                  const q = e.target.value;
                  setFindQuery(q);
                  if (activePaneId && q) controller.findNext(activePaneId, q, findCaseSensitive);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && activePaneId && findQuery) {
                    e.preventDefault();
                    if (e.shiftKey) controller.findPrevious(activePaneId, findQuery, findCaseSensitive);
                    else controller.findNext(activePaneId, findQuery, findCaseSensitive);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    closeFindBar();
                  }
                }}
              />
              <button
                className={`tb-btn ${findCaseSensitive ? "btn-active" : ""}`}
                title="Case Sensitive"
                onClick={() => setFindCaseSensitive((v) => !v)}
              >
                Aa
              </button>
              <button
                className="tb-btn"
                title="Previous (⇧Enter)"
                onClick={() => activePaneId && controller.findPrevious(activePaneId, findQuery, findCaseSensitive)}
              >
                ↑
              </button>
              <button
                className="tb-btn"
                title="Next (Enter)"
                onClick={() => activePaneId && controller.findNext(activePaneId, findQuery, findCaseSensitive)}
              >
                ↓
              </button>
              <button className="icon-btn" title="Close (Esc)" onClick={closeFindBar}>
                ×
              </button>
            </div>
          )}

          {tabs.map((tab) => {
            const isTabVisible = tab.id === activeTab?.id;
            const showHeaders = countPanes(tab.root) > 1;
            return (
              <div
                key={tab.id}
                className="tab-workspace"
                style={{ display: isTabVisible ? "flex" : "none" }}
              >
                <SplitTreeView
                  node={tab.root}
                  activePaneId={tab.activePaneId}
                  visible={isTabVisible}
                  showHeaders={showHeaders}
                  broadcastActive={showHeaders && Boolean(broadcastByTab[tab.id])}
                  controller={controller}
                  onFocus={(pid) => {
                    setTabs((prev) =>
                      prev.map((t) => (t.id === tab.id ? { ...t, activePaneId: pid } : t))
                    );
                  }}
                  onClose={(pid) => closePaneInTab(tab.id, pid)}
                  onResizeSplit={(splitId, ratio) => {
                    setTabs((prev) =>
                      prev.map((t) =>
                        t.id === tab.id ? { ...t, root: updateSplitRatio(t.root, splitId, ratio) } : t
                      )
                    );
                  }}
                />
              </div>
            );
          })}
        </main>

        <HistoryDrawer
          open={historyDrawerOpen}
          sessionKey={activeSessionKey}
          shellIntegrationActive={Boolean(activePaneId && shellIntegrationByPane[activePaneId])}
          isRemoteSsh={activeStats?.kind === "ssh"}
          history={historyEntries}
          snippets={snippets}
          onClose={() => setHistoryDrawerOpen(false)}
          onFillCommand={handleFillCommand}
          onRunCommand={handleRunCommand}
          onPinToSnippet={handlePinToSnippet}
          onAddSnippet={handleAddSnippet}
          onDeleteSnippet={handleDeleteSnippet}
          onClearHistory={handleClearHistory}
          onCopyRemoteIntegration={handleCopyRemoteIntegration}
        />
      </div>

      {/* Bottom Minimal Status Bar (24px) + Remote Resource Monitor */}
      <footer className="status-bar">
        <div className="status-group">
          <span className="status-identity">
            <span
              className={`tab-dot ${
                activeStats?.error ? "err" : activeStats?.kind === "ssh" ? "ssh" : ""
              }`}
            />
            <span>
              {activeSsh
                ? `${activeSsh.username}@${activeSsh.host}:${activeSsh.port}`
                : activeTab?.title || "Local zsh"}
            </span>
          </span>
          {activeTabBroadcast && (
            <button
              className="status-pill broadcast"
              style={{ border: "none", cursor: "pointer" }}
              onClick={toggleActiveTabBroadcast}
              title="点击关闭多窗格同步输入 (⇧⌘I)"
            >
              同步输入中 ({activeTabPaneCount} 窗格)
            </button>
          )}
        </div>

        {settings.showResourceMonitor && resourceView && resourceView.supported && (
          <button
            className="status-btn"
            title="点击展开远程主机 CPU / 内存 / 磁盘 / 网络详情"
            onClick={() => setResourcePopoverOpen((v) => !v)}
          >
            <span>CPU {resourceView.cpuPct !== null ? `${resourceView.cpuPct}%` : "…"}</span>
            <span>
              MEM {resourceView.memUsedGb.toFixed(1)}/{resourceView.memTotalGb.toFixed(0)}G
            </span>
            <span>
              ↓{formatRate(resourceView.rxKbps)} ↑{formatRate(resourceView.txKbps)}
            </span>
          </button>
        )}

        <div className="status-group" style={{ flexShrink: 0 }}>
          {activeSsh && (
            <button
              className="status-btn"
              title="管理当前 SSH 会话的本地端口转发 (-L)"
              onClick={() => {
                setTunnelError(null);
                void refreshActiveTunnels();
                setTunnelsOpen(true);
              }}
            >
              Tunnels{activeTunnels.length > 0 ? ` (${activeTunnels.length})` : ""}
            </button>
          )}
          {activeSsh?.sftpReady && activeSftpKey && (
            <button
              className="status-btn"
              onClick={() => {
                const next = !activeSftpState.follow;
                updateSftpState(activeSftpKey, (prev) => ({
                  ...prev,
                  follow: next,
                  followStatus: next ? "OSC 7 Ready" : "Paused (manual)",
                }));
              }}
            >
              Follow: {activeSftpState.follow ? "ON" : "OFF"}
            </button>
          )}
          <button
            className="status-btn"
            title="点击重置字号 (⌘0)"
            onClick={() => adjustFontSize("reset")}
          >
            {settings.fontSize}px
          </button>
          {settings.optionAsMeta && <span className="status-pill">Opt=Meta</span>}
          {activeRenderer === "webgl" && <span className="status-pill">WebGL</span>}
        </div>

        {resourcePopoverOpen && resourceView && resourceView.supported && (
          <div className="resource-popover">
            <div className="res-row-head" style={{ fontWeight: 600 }}>
              <span>远程主机资源 · {activeSsh?.host}</span>
              <button className="icon-btn" onClick={() => setResourcePopoverOpen(false)}>
                <IconClose size={11} />
              </button>
            </div>
            <div>
              <div className="res-row-head">
                <span>CPU</span>
                <span style={{ fontFamily: '"SF Mono", Menlo, monospace' }}>
                  {resourceView.cpuPct !== null ? `${resourceView.cpuPct}%` : "采样中…"}
                  {resourceView.load1m !== null ? ` · Load ${resourceView.load1m.toFixed(2)}` : ""}
                </span>
              </div>
              <div className="res-bar-track">
                <div
                  className="res-bar-fill"
                  style={{
                    width: `${resourceView.cpuPct ?? 0}%`,
                    background: "var(--success)",
                  }}
                />
              </div>
            </div>
            <div>
              <div className="res-row-head">
                <span>Memory</span>
                <span style={{ fontFamily: '"SF Mono", Menlo, monospace' }}>
                  {resourceView.memUsedGb.toFixed(1)} / {resourceView.memTotalGb.toFixed(1)} GB (
                  {resourceView.memPct}%)
                </span>
              </div>
              <div className="res-bar-track">
                <div
                  className="res-bar-fill"
                  style={{ width: `${resourceView.memPct}%`, background: "var(--accent)" }}
                />
              </div>
            </div>
            <div>
              <div className="res-row-head">
                <span>Disk ({resourceView.diskMount})</span>
                <span style={{ fontFamily: '"SF Mono", Menlo, monospace' }}>
                  {resourceView.diskUsedGb.toFixed(0)} / {resourceView.diskTotalGb.toFixed(0)} GB (
                  {resourceView.diskPct}%)
                </span>
              </div>
              <div className="res-bar-track">
                <div
                  className="res-bar-fill"
                  style={{ width: `${resourceView.diskPct}%`, background: "var(--broadcast)" }}
                />
              </div>
            </div>
            <div
              className="res-row-head"
              style={{
                color: "var(--text-muted)",
                fontSize: 10.5,
                paddingTop: 4,
                borderTop: "1px solid var(--border)",
              }}
            >
              <span>
                Net: ↓ {formatRate(resourceView.rxKbps)} · ↑ {formatRate(resourceView.txKbps)}
              </span>
              <span>4s 只读采样</span>
            </div>
          </div>
        )}
      </footer>

      {/* M4: Drag-and-drop explicit target overlay */}
      {dragHovering && activeSsh && (
        <div className="drop-overlay">
          <div className="drop-card">
            <strong>
              Drop to upload → {activeSsh.username}@{activeSsh.host}:{activeSftpState.path}
            </strong>
            <span>Files will be uploaded via backend-authorized grants on the active SSH transport.</span>
          </div>
        </div>
      )}

      {/* M3: Multi-line paste safety confirmation modal */}
      {pendingPasteText !== null && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Confirm Multi-Line Paste</h3>
            <p>
              You are about to paste{" "}
              <strong>{pendingPasteText.split(/\r\n|\r|\n/).length} lines</strong> into the active
              terminal. Multi-line text may execute commands immediately.
            </p>
            <div className="fingerprint-box">
              {pendingPasteText.split(/\r\n|\r|\n/).slice(0, 8).join("\n")}
              {pendingPasteText.split(/\r\n|\r|\n/).length > 8 ? "\n..." : ""}
            </div>
            <div className="modal-actions">
              <button
                className="tb-btn"
                onClick={() => {
                  setPendingPasteText(null);
                  if (activePaneId) controller.focusPane(activePaneId);
                }}
              >
                Cancel
              </button>
              <button
                className="tb-btn btn-primary"
                onClick={() => {
                  const text = pendingPasteText;
                  setPendingPasteText(null);
                  if (activePaneId) controller.pasteText(activePaneId, text);
                }}
              >
                Paste Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Password / Key Passphrase Prompt Modal (supports encrypted private keys + macOS Keychain) */}
      {connectPromptProfile && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Connect to {connectPromptProfile.name}</h3>
            <p>
              {connectPromptProfile.username}@{connectPromptProfile.host}:{connectPromptProfile.port}
              {promptJumpProfile ? ` (via ${promptJumpProfile.name})` : ""}
            </p>
            {promptJumpProfile &&
              (promptJumpProfile.auth_method === "password" ||
                promptJumpProfile.auth_method === "key_file") && (
                <input
                  type="password"
                  className="input-sm"
                  placeholder={
                    promptJumpProfile.auth_method === "key_file"
                      ? `Jump key passphrase (optional, ${promptJumpProfile.host})`
                      : `Jump host password (${promptJumpProfile.username}@${promptJumpProfile.host})`
                  }
                  value={connectJumpSecret}
                  onChange={(e) => setConnectJumpSecret(e.target.value)}
                />
              )}
            {(connectPromptProfile.auth_method === "password" ||
              connectPromptProfile.auth_method === "key_file") && (
              <input
                type="password"
                autoFocus
                className="input-sm"
                placeholder={
                  connectPromptProfile.auth_method === "key_file"
                    ? "Private key passphrase (leave blank if unencrypted)"
                    : "Target password (never stored in SQLite)"
                }
                value={connectSecret}
                onChange={(e) => setConnectSecret(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const p = connectPromptProfile;
                    const mode = connectPromptMode;
                    const sec = connectSecret;
                    const jSec = connectJumpSecret;
                    const shouldSave = saveToKeychain;
                    setConnectPromptProfile(null);
                    setConnectSecret("");
                    setConnectJumpSecret("");
                    void (async () => {
                      if (shouldSave && sec) {
                        await invoke("save_profile_secret", { profileId: p.id, secret: sec }).catch(
                          () => {}
                        );
                      }
                      if (shouldSave && jSec && p.jump_profile_id) {
                        await invoke("save_profile_secret", {
                          profileId: p.jump_profile_id,
                          secret: jSec,
                        }).catch(() => {});
                      }
                      if (mode === "split") openSshInSplit(p, sec || undefined, jSec || undefined);
                      else openSshTab(p, sec || undefined, jSec || undefined);
                    })();
                  }
                }}
              />
            )}
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={saveToKeychain}
                onChange={(e) => setSaveToKeychain(e.target.checked)}
              />
              Save in macOS Keychain (never stored in SQLite)
            </label>
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => setConnectPromptProfile(null)}>
                Cancel
              </button>
              <button
                className="tb-btn btn-primary"
                onClick={async () => {
                  const p = connectPromptProfile;
                  const mode = connectPromptMode;
                  const sec = connectSecret;
                  const jSec = connectJumpSecret;
                  const shouldSave = saveToKeychain;
                  setConnectPromptProfile(null);
                  setConnectSecret("");
                  setConnectJumpSecret("");
                  if (shouldSave && sec) {
                    await invoke("save_profile_secret", { profileId: p.id, secret: sec }).catch(
                      () => {}
                    );
                  }
                  if (shouldSave && jSec && p.jump_profile_id) {
                    await invoke("save_profile_secret", {
                      profileId: p.jump_profile_id,
                      secret: jSec,
                    }).catch(() => {});
                  }
                  if (mode === "split") openSshInSplit(p, sec || undefined, jSec || undefined);
                  else openSshTab(p, sec || undefined, jSec || undefined);
                }}
              >
                Connect
              </button>
            </div>
          </div>
        </div>
      )}

      {/* B08/B09: Keyboard-Interactive / OTP Multi-Factor Authentication Modal */}
      {kbdChallenge && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>{kbdChallenge.name || "SSH Verification Required"}</h3>
            <p>
              {kbdChallenge.user}@{kbdChallenge.host}:{kbdChallenge.port}
              {kbdChallenge.instructions ? ` — ${kbdChallenge.instructions}` : ""}
            </p>
            {kbdChallenge.prompts.map((pr, idx) => (
              <div key={idx} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={{ fontSize: 12 }}>{pr.text}</span>
                <input
                  type={pr.echo ? "text" : "password"}
                  autoFocus={idx === 0}
                  className="input-sm"
                  value={kbdAnswers[idx] ?? ""}
                  onChange={(e) => {
                    const next = [...kbdAnswers];
                    next[idx] = e.target.value;
                    setKbdAnswers(next);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && idx === kbdChallenge.prompts.length - 1) {
                      void handleAnswerKbd(true);
                    }
                  }}
                />
              </div>
            ))}
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => void handleAnswerKbd(false)}>
                Cancel
              </button>
              <button className="tb-btn btn-primary" onClick={() => void handleAnswerKbd(true)}>
                Submit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SFTP mkdir / rename / delete confirmation modal (bound to frozen paneId/epoch/host) */}
      {sftpAction && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>
              {sftpAction.kind === "mkdir"
                ? `New Folder on ${sftpAction.host}`
                : sftpAction.kind === "rename"
                ? `Rename ${sftpAction.entry.display_name} on ${sftpAction.host}`
                : `Delete ${sftpAction.entry.display_name} on ${sftpAction.host}?`}
            </h3>
            {sftpAction.kind === "delete" ? (
              <p>
                This will permanently remove <strong>{sftpAction.entry.display_name}</strong> on{" "}
                <strong>{sftpAction.host}</strong> (directories must be empty; no recursive delete).
              </p>
            ) : (
              <input
                autoFocus
                className="input-sm"
                placeholder={sftpAction.kind === "mkdir" ? "folder-name" : "new-name"}
                value={sftpAction.value}
                onChange={(e) => setSftpAction({ ...sftpAction, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleConfirmSftpAction();
                }}
              />
            )}
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => setSftpAction(null)}>
                Cancel
              </button>
              <button
                className={`tb-btn ${sftpAction.kind === "delete" ? "btn-danger" : "btn-primary"}`}
                onClick={() => void handleConfirmSftpAction()}
              >
                {sftpAction.kind === "delete" ? "Delete" : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* M3: Appearance, Font & Terminal Settings Modal (⌘,) */}
      {settingsOpen && (
        <div className="modal-backdrop" onMouseDown={() => setSettingsOpen(false)}>
          <div className="modal-card" onMouseDown={(e) => e.stopPropagation()}>
            <h3>Terminal &amp; Appearance Settings</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span>Appearance</span>
                <select
                  className="input-sm"
                  value={settings.appearance}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      appearance: e.target.value as AppearanceMode,
                    }))
                  }
                >
                  <option value="system">Follow macOS System</option>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                </select>
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span>Terminal Color Scheme</span>
                <select
                  className="input-sm"
                  value={settings.themePreset}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      themePreset: e.target.value as ThemePresetId,
                    }))
                  }
                >
                  <option value="auto">Auto (Match Appearance)</option>
                  {Object.entries(THEME_PRESETS).map(([id, preset]) => (
                    <option key={id} value={id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span>Font Family</span>
                <select
                  className="input-sm"
                  value={settings.fontFamily}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, fontFamily: e.target.value }))
                  }
                >
                  {FONT_PRESETS.map((fp) => (
                    <option key={fp.label} value={fp.value}>
                      {fp.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="form-row">
                <label style={{ flex: 1, display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Font Size ({settings.fontSize}px)</span>
                  <input
                    type="range"
                    min={10}
                    max={24}
                    step={1}
                    value={settings.fontSize}
                    onChange={(e) =>
                      setSettings((prev) => ({ ...prev, fontSize: Number(e.target.value) }))
                    }
                  />
                </label>
                <label style={{ flex: 1, display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Line Height ({settings.lineHeight})</span>
                  <input
                    type="range"
                    min={1.1}
                    max={1.6}
                    step={0.05}
                    value={settings.lineHeight}
                    onChange={(e) =>
                      setSettings((prev) => ({ ...prev, lineHeight: Number(e.target.value) }))
                    }
                  />
                </label>
              </div>

              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                <span>Cursor Style</span>
                <select
                  className="input-sm"
                  value={settings.cursorStyle}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      cursorStyle: e.target.value as CursorStyle,
                    }))
                  }
                >
                  <option value="block">Block</option>
                  <option value="bar">Bar (I-Beam)</option>
                  <option value="underline">Underline</option>
                </select>
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.cursorBlink}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, cursorBlink: e.target.checked }))
                  }
                />
                Cursor Blink
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.optionAsMeta}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, optionAsMeta: e.target.checked }))
                  }
                />
                Use Option as Meta Key (Emacs / Vim / tmux)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.multilinePasteGuard}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      multilinePasteGuard: e.target.checked,
                    }))
                  }
                />
                Confirm before pasting multi-line text
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.copyOnSelect}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, copyOnSelect: e.target.checked }))
                  }
                />
                Copy on Select (MobaXterm 手感：选中即复制)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.rightClickPaste}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, rightClickPaste: e.target.checked }))
                  }
                />
                Right-Click Paste (MobaXterm 手感：右键直接粘贴)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.logHighlight}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, logHighlight: e.target.checked }))
                  }
                />
                Log Keyword Highlighting (自动弱着色 ERROR / WARN / FAILED)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={settings.showResourceMonitor}
                  onChange={(e) =>
                    setSettings((prev) => ({ ...prev, showResourceMonitor: e.target.checked }))
                  }
                />
                Show Remote Server Resource Monitor (Linux CPU / MEM / Net)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={activeRenderer === "webgl"}
                  onChange={(e) =>
                    activePaneId && controller.toggleWebgl(activePaneId, e.target.checked)
                  }
                />
                Enable WebGL GPU Renderer (Current Pane · Advanced)
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  opacity: 0.55,
                  cursor: "not-allowed",
                }}
                title="H04: 原文件覆盖在 M5 全部验收通过前强制锁定"
              >
                <input type="checkbox" checked={false} disabled />
                Enable Remote Edit &amp; Explicit Atomic Save Back (Locked · Pending M5)
              </label>
            </div>
            <div className="modal-actions">
              <button
                className="tb-btn"
                onClick={() => setSettings({ ...DEFAULT_SETTINGS })}
              >
                Reset Defaults
              </button>
              <button
                className="tb-btn btn-primary"
                onClick={() => setSettingsOpen(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* M5: Remote Edit Version Conflict Guard Modal */}
      {editConflict && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Remote File Conflict Detected</h3>
            <p>{editConflict.message}</p>
            <p>
              HarborTerm verified remote metadata &amp; SHA-256 and blocked overwrite to prevent
              data loss. Your local edited copy is preserved.
            </p>
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => setEditConflict(null)}>
                Cancel (Keep Local Copy)
              </button>
              <button
                className="tb-btn btn-danger"
                onClick={() => {
                  const h = editConflict.handle;
                  setEditConflict(null);
                  void handleSaveEdit(h, true);
                }}
              >
                Overwrite Remote Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Per-Profile Startup Command Editor Modal */}
      {editingStartupProfile && (
        <div className="modal-backdrop" onClick={() => setEditingStartupProfile(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>登录后自动执行命令 (Startup Command)</h3>
            <p>
              为 <strong>{editingStartupProfile.profile.name}</strong> 设置连接成功后自动发送的命令（例如{" "}
              <code>wsl</code> 或 <code>cd /workspace &amp;&amp; bash</code>；留空则禁用）。
            </p>
            <input
              className="input-sm"
              autoFocus
              placeholder="例如：wsl"
              value={editingStartupProfile.value}
              onChange={(e) =>
                setEditingStartupProfile((prev) =>
                  prev ? { ...prev, value: e.target.value } : null
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const id = editingStartupProfile.profile.id;
                  const val = editingStartupProfile.value.trim();
                  setStartupCommands((prev) => {
                    const next = { ...prev };
                    if (val) next[id] = val;
                    else delete next[id];
                    saveStartupCommands(next);
                    return next;
                  });
                  setEditingStartupProfile(null);
                }
              }}
            />
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => setEditingStartupProfile(null)}>
                取消
              </button>
              <button
                className="tb-btn btn-primary"
                onClick={() => {
                  const id = editingStartupProfile.profile.id;
                  const val = editingStartupProfile.value.trim();
                  setStartupCommands((prev) => {
                    const next = { ...prev };
                    if (val) next[id] = val;
                    else delete next[id];
                    saveStartupCommands(next);
                    return next;
                  });
                  setEditingStartupProfile(null);
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Safe Session Profile Delete Confirmation Modal */}
      {pendingDeleteProfile && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>删除 SSH 会话配置</h3>
            <p>
              确定要删除 <strong>{pendingDeleteProfile.name}</strong>（
              {pendingDeleteProfile.username}@{pendingDeleteProfile.host}:
              {pendingDeleteProfile.port}）吗？此操作仅删除本地保存的配置。
            </p>
            <div className="modal-actions">
              <button className="tb-btn" onClick={() => setPendingDeleteProfile(null)}>
                取消
              </button>
              <button
                className="tb-btn btn-danger"
                onClick={async () => {
                  const id = pendingDeleteProfile.id;
                  setPendingDeleteProfile(null);
                  await invoke("delete_profile", { id });
                  await reloadProfiles();
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Visual SSH Local Port Forwarding (-L Tunneling) Modal */}
      {tunnelsOpen && (
        <div className="modal-backdrop" onClick={() => setTunnelsOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>SSH 端口转发 (-L Local Tunneling)</h3>
            {activeStats?.kind === "ssh" && activeSsh && activeStats.backendPaneId > 0 ? (
              <>
                <p>
                  当前隧道绑定会话：<strong>{activeSsh.username}@{activeSsh.host}:{activeSsh.port}</strong>
                  （仅监听本机 <code>127.0.0.1</code>，关闭会话自动回收）
                </p>
                <div className="form-row">
                  <input
                    className="input-sm port-input"
                    placeholder="本地端口"
                    value={tunnelLocalPort}
                    onChange={(e) => setTunnelLocalPort(e.target.value)}
                  />
                  <input
                    className="input-sm"
                    placeholder="远端目标主机 (127.0.0.1)"
                    value={tunnelRemoteHost}
                    onChange={(e) => setTunnelRemoteHost(e.target.value)}
                  />
                  <input
                    className="input-sm port-input"
                    placeholder="远端端口"
                    value={tunnelRemotePort}
                    onChange={(e) => setTunnelRemotePort(e.target.value)}
                  />
                  <button
                    className="tb-btn btn-primary"
                    onClick={async () => {
                      setTunnelError(null);
                      const lp = Number(tunnelLocalPort);
                      const rp = Number(tunnelRemotePort);
                      if (!Number.isInteger(lp) || lp < 1 || lp > 65535) {
                        setTunnelError("本地端口需为 1–65535");
                        return;
                      }
                      if (!Number.isInteger(rp) || rp < 1 || rp > 65535) {
                        setTunnelError("远端端口需为 1–65535");
                        return;
                      }
                      try {
                        await invoke("ssh_start_local_forward", {
                          paneId: activeStats.backendPaneId,
                          epoch: activeStats.epoch,
                          localPort: lp,
                          remoteHost: tunnelRemoteHost.trim() || "127.0.0.1",
                          remotePort: rp,
                        });
                        await refreshActiveTunnels();
                      } catch (err) {
                        setTunnelError(String(err));
                      }
                    }}
                  >
                    启动
                  </button>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {[
                    { label: "Jupyter 8888", p: "8888" },
                    { label: "TensorBoard 6006", p: "6006" },
                    { label: "Web 8080", p: "8080" },
                  ].map((preset) => (
                    <button
                      key={preset.p}
                      className="sftp-pill-btn"
                      onClick={() => {
                        setTunnelLocalPort(preset.p);
                        setTunnelRemoteHost("127.0.0.1");
                        setTunnelRemotePort(preset.p);
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {tunnelError && <div className="error-box">{tunnelError}</div>}
                <div className="tunnel-list">
                  {activeTunnels.length === 0 ? (
                    <div className="empty-hint" style={{ padding: "8px 2px" }}>
                      当前会话暂无活跃端口转发。
                    </div>
                  ) : (
                    activeTunnels.map((t) => (
                      <div key={t.forward_id} className="tunnel-row">
                        <span>
                          {t.bind_addr}:{t.local_port} → {t.remote_host}:{t.remote_port}
                        </span>
                        <div style={{ display: "flex", gap: 4 }}>
                          <button
                            className="tb-btn"
                            onClick={() =>
                              void invoke("open_external_url", {
                                url: `http://${t.bind_addr}:${t.local_port}`,
                              }).catch(() => {})
                            }
                          >
                            打开
                          </button>
                          <button
                            className="tb-btn btn-danger"
                            onClick={async () => {
                              await invoke("ssh_stop_local_forward", {
                                paneId: activeStats.backendPaneId,
                                forwardId: t.forward_id,
                              }).catch(() => {});
                              await refreshActiveTunnels();
                            }}
                          >
                            停止
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            ) : (
              <p>请先切换到已连接的 SSH 会话标签，再配置端口转发。</p>
            )}
            <div className="modal-actions">
              <button className="tb-btn btn-primary" onClick={() => setTunnelsOpen(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* X11 Diagnostics Modal */}
      {x11DiagOpen && (
        <div className="modal-backdrop" onClick={() => setX11DiagOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>X11 转发环境检测 (Linux GUI / EDA)</h3>
            <p>{x11Probe ? x11Probe.note : "正在检测本地 XQuartz 环境…"}</p>
            {x11Probe && (
              <div className="fingerprint-box">
                {`XQuartz Installed: ${x11Probe.xquartz_installed ? "Yes" : "No"}\nDISPLAY: ${
                  x11Probe.display ?? "(not set)"
                }\nReady: ${x11Probe.available ? "Yes" : "No"}`}
              </div>
            )}
            <div className="modal-actions">
              <button className="tb-btn btn-primary" onClick={() => setX11DiagOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Command Palette (⌘K) */}
      <CommandPalette
        open={paletteOpen}
        profiles={paletteProfiles}
        actions={paletteActions}
        snippets={snippets}
        onClose={() => setPaletteOpen(false)}
        onConnectProfile={(profileId, mode) => {
          const p = profileById.get(profileId);
          if (p) void triggerProfileConnect(p, mode);
        }}
        onRunSnippet={handleRunCommand}
      />

      {/* Host Key Verification Modal (B01) */}
      {hostKeyPrompt && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Verify SSH Host Key</h3>
            <p>
              The authenticity of host <strong>{hostKeyPrompt.host}:{hostKeyPrompt.port}</strong> cannot be
              established ({hostKeyPrompt.algorithm}).
            </p>
            <div className="fingerprint-box">{hostKeyPrompt.fingerprint}</div>
            <div className="modal-actions">
              <button className="tb-btn btn-danger" onClick={() => void handleAnswerHostKey("reject")}>
                Reject
              </button>
              <button className="tb-btn" onClick={() => void handleAnswerHostKey("accept_once")}>
                Trust Once
              </button>
              <button
                className="tb-btn btn-primary"
                onClick={() => void handleAnswerHostKey("accept_and_save")}
              >
                Trust &amp; Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
