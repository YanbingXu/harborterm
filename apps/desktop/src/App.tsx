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
  controller,
  onFocus,
  onSplit,
  onClose,
}: {
  pane: PaneDescriptor;
  isActive: boolean;
  visible: boolean;
  showHeader: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
  onSplit: (paneId: string, direction: SplitDirection) => void;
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
      className={`pane-surface ${isActive ? "pane-active" : "pane-inactive"}`}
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
              className="pane-mini-btn"
              title="Split Horizontally (⌘D)"
              onClick={(e) => {
                e.stopPropagation();
                onSplit(pane.id, "horizontal");
              }}
            >
              ◫
            </button>
            <button
              className="pane-mini-btn"
              title="Split Vertically (⇧⌘D)"
              onClick={(e) => {
                e.stopPropagation();
                onSplit(pane.id, "vertical");
              }}
            >
              ⬓
            </button>
            <button
              className="pane-mini-btn close"
              title="Close Pane (⌘W)"
              onClick={(e) => {
                e.stopPropagation();
                onClose(pane.id);
              }}
            >
              ×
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
  controller,
  onFocus,
  onSplit,
  onClose,
  onResizeSplit,
}: {
  node: SplitNode;
  activePaneId: string;
  visible: boolean;
  showHeaders: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
  onSplit: (paneId: string, direction: SplitDirection) => void;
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
        controller={controller}
        onFocus={onFocus}
        onSplit={onSplit}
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
          controller={controller}
          onFocus={onFocus}
          onSplit={onSplit}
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
          controller={controller}
          onFocus={onFocus}
          onSplit={onSplit}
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

  // Host key verification modal (B01) & Keyboard-interactive / OTP modal (B08/B09)
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);
  const [kbdChallenge, setKbdChallenge] = useState<KbdChallenge | null>(null);
  const [kbdAnswers, setKbdAnswers] = useState<string[]>([]);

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

  // P0-3: Per-(paneId, epoch) isolated SFTP state + latest request sequence per pane
  const [sftpByPane, setSftpByPane] = useState<Record<string, SftpPaneState>>({});
  const sftpSeqByPaneRef = useRef<Record<string, number>>({});
  const [transfersByPane, setTransfersByPane] = useState<Record<number, TransferProgressEvent[]>>({});
  const [dragHovering, setDragHovering] = useState(false);

  const osc7CallbackRef = useRef<(uiPaneId: string, host: string, path: string) => void>(() => {});

  const controllerRef = useRef<TerminalController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new TerminalController(
      (uiPaneId, stats) => {
        setStatsMap((prev) => ({ ...prev, [uiPaneId]: stats }));
      },
      (uiPaneId, host, path) => {
        osc7CallbackRef.current(uiPaneId, host, path);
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
  }, [controller, settings, systemPrefersDark]);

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
      setHostKeyPrompt(ev.payload);
    });
    const unlistenKbd = listen<KbdChallenge>("harborterm://kbd-prompt", (ev) => {
      setKbdChallenge(ev.payload);
      setKbdAnswers(ev.payload.prompts.map(() => ""));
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

  // P0-3: Per-(paneId, epoch) SFTP listing with monotonic sequence guard discarding stale responses
  const loadSftpDir = useCallback(
    async (
      backendPaneId: number,
      epoch: number,
      dir: string,
      options?: { silentError?: boolean; pauseFollow?: boolean }
    ) => {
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
          return false; // Discard stale out-of-order response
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
        return true;
      } catch (e) {
        if (sftpSeqByPaneRef.current[key] !== reqSeq) {
          return false;
        }
        updateSftpState(key, (prev) => ({
          ...prev,
          loading: false,
          error: options?.silentError ? prev.error : String(e),
        }));
        return false;
      }
    },
    [updateSftpState]
  );

  // P1-2: Strict OSC 7 host verification & per-pane isolation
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
    void loadSftpDir(st.backendPaneId, st.epoch, oscPath, { silentError: true }).then((ok) => {
      updateSftpState(key, (prev) => ({
        ...prev,
        follow: ok ? prev.follow : false,
        followStatus: ok ? `OSC 7: ${oscPath}` : "Paused (OSC 7 path unreadable)",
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

  const menuRef = useRef({
    createLocalTab,
    splitActiveTab,
    closeActivePane,
    openFindBar,
    adjustFontSize,
    openSettings: () => setSettingsOpen(true),
  });
  menuRef.current = {
    createLocalTab,
    splitActiveTab,
    closeActivePane,
    openFindBar,
    adjustFontSize,
    openSettings: () => setSettingsOpen(true),
  };

  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    void listen<string>("harborterm://menu-action", (event) => {
      switch (event.payload) {
        case "new-tab":
          menuRef.current.createLocalTab();
          break;
        case "split-horizontal":
          menuRef.current.splitActiveTab("horizontal");
          break;
        case "split-vertical":
          menuRef.current.splitActiveTab("vertical");
          break;
        case "close-pane":
          menuRef.current.closeActivePane();
          break;
        case "find-terminal":
          menuRef.current.openFindBar();
          break;
        case "open-settings":
          menuRef.current.openSettings();
          break;
        case "zoom-in":
          menuRef.current.adjustFontSize(1);
          break;
        case "zoom-out":
          menuRef.current.adjustFontSize(-1);
          break;
        case "zoom-reset":
          menuRef.current.adjustFontSize("reset");
          break;
      }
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
  }, [adjustFontSize, closeFindBar, findOpen, openFindBar, settingsOpen, tabs]);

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
    setHostKeyPrompt(null);
    await invoke("answer_host_key", { challengeId: cid, answer });
  };

  const handleAnswerKbd = async (submit: boolean) => {
    if (!kbdChallenge) return;
    const cid = kbdChallenge.challenge_id;
    const ans = submit ? kbdAnswers : null;
    setKbdChallenge(null);
    setKbdAnswers([]);
    await invoke("answer_kbd_interactive", { challengeId: cid, answers: ans });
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
      if (!forceOverwrite && msg.includes("REMOTE_MODIFIED_CONFLICT")) {
        setEditConflict({ handle, message: msg });
      } else {
        updateSftpState(key, (prev) => ({ ...prev, error: msg }));
      }
    }
  };

  const handleDiscardEdit = async (handle: RemoteEditHandle) => {
    setActiveEdits((prev) => prev.filter((e) => e.edit_id !== handle.edit_id));
    await invoke("sftp_discard_edit", {
      paneId: handle.pane_id,
      epoch: handle.epoch,
      editId: handle.edit_id,
    }).catch(() => {});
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

  const promptJumpProfile = connectPromptProfile?.jump_profile_id
    ? profileById.get(connectPromptProfile.jump_profile_id)
    : undefined;

  return (
    <div className="app-shell">
      <header className="titlebar" data-tauri-drag-region>
        <div className="traffic-light-spacer" />
        <button className="tb-btn" title="Toggle Sidebar (⌘\)" onClick={() => setSidebarOpen((v) => !v)}>
          ☰
        </button>
        <div className="tab-strip">
          {tabs.map((tab) => {
            const paneTotal = countPanes(tab.root);
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={tab.id === activeTab?.id}
                className={`tab-item ${tab.id === activeTab?.id ? "tab-active" : ""}`}
                onClick={() => setActiveTabId(tab.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTabById(tab.id);
                  }
                }}
              >
                <span className="tab-label">
                  {tab.title}
                  {paneTotal > 1 ? ` (${paneTotal})` : ""}
                </span>
                <button
                  className="tab-close-btn"
                  title="Close Tab (⌘W)"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTabById(tab.id);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button className="tb-btn" title="New Local Tab (⌘T)" onClick={createLocalTab}>
            +
          </button>
        </div>
        <div className="tb-actions">
          <button className="tb-btn" onClick={openFindBar} title="Find in Terminal (⌘F)">
            Find
          </button>
          <button className="tb-btn" onClick={() => splitActiveTab("horizontal")} title="Split Horizontal (⌘D)">
            ◫
          </button>
          <button className="tb-btn" onClick={() => splitActiveTab("vertical")} title="Split Vertical (⇧⌘D)">
            ⬓
          </button>
          <button
            className="tb-btn"
            onClick={() => activePaneId && controller.toggleWebgl(activePaneId, activeRenderer !== "webgl")}
          >
            WebGL: {activeRenderer === "webgl" ? "ON" : "OFF"}
          </button>
          <button
            className="tb-btn"
            onClick={() =>
              setSettings((prev) => ({ ...prev, optionAsMeta: !prev.optionAsMeta }))
            }
          >
            Opt=Meta: {settings.optionAsMeta ? "ON" : "OFF"}
          </button>
          <button
            className="tb-btn"
            onClick={() =>
              setSettings((prev) => {
                const order: AppearanceMode[] = ["system", "dark", "light"];
                const next = order[(order.indexOf(prev.appearance) + 1) % order.length];
                return { ...prev, appearance: next, themePreset: "auto" };
              })
            }
            title="Cycle Appearance: System / Dark / Light"
          >
            {settings.appearance === "system"
              ? "◐ System"
              : settings.appearance === "dark"
              ? "☾ Dark"
              : "☀ Light"}
          </button>
          <button
            className="tb-btn"
            onClick={() => setSettingsOpen(true)}
            title="Settings (⌘,)"
          >
            ⚙
          </button>
        </div>
      </header>

      <div className="workspace">
        {sidebarOpen && (
          <aside className="sidebar">
            <div className="sidebar-tabs">
              <button
                className={`sidebar-tab ${sidebarMode === "sessions" ? "active" : ""}`}
                onClick={() => setSidebarMode("sessions")}
              >
                Sessions
              </button>
              <button
                className={`sidebar-tab ${sidebarMode === "sftp" ? "active" : ""}`}
                onClick={() => setSidebarMode("sftp")}
              >
                SFTP {activeSsh?.sftpReady ? "●" : ""}
              </button>
            </div>

            {sidebarMode === "sessions" ? (
              <div className="sidebar-panel">
                <div className="panel-toolbar">
                  <input
                    className="input-sm"
                    placeholder="Search sessions..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <button className="tb-btn" onClick={() => setShowNewProfile((v) => !v)}>
                    + SSH
                  </button>
                  <button
                    className="tb-btn"
                    title="Safe allowlist import from ~/.ssh/config"
                    onClick={() => void handleImportSshConfig()}
                  >
                    Import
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
                                    </div>
                                    <div className="session-sub">
                                      {p.username}@{p.host}:{p.port}
                                    </div>
                                  </button>
                                  {(p.auth_method === "key_file" || p.auth_method === "password") && (
                                    <button
                                      className="icon-btn"
                                      title="Connect with Password / Key Passphrase"
                                      onClick={() => void triggerProfileConnect(p, "tab", true)}
                                    >
                                      🔑
                                    </button>
                                  )}
                                  <button
                                    className="icon-btn"
                                    title="Open in Split Pane"
                                    onClick={() => void triggerProfileConnect(p, "split")}
                                  >
                                    ◫
                                  </button>
                                  <button
                                    className="icon-btn"
                                    title="Delete Profile"
                                    onClick={async () => {
                                      await invoke("delete_profile", { id: p.id });
                                      await reloadProfiles();
                                    }}
                                  >
                                    ×
                                  </button>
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
                    <div className="sftp-banner">
                      <div className="sftp-host">
                        {activeSsh.username}@{activeSsh.host}:{activeSsh.port}
                      </div>
                      <div className="sftp-meta">
                        Epoch #{activeStats.epoch} · {activeSsh.sftpStatusNote}
                      </div>
                      <div className="sftp-follow-row">
                        {activeSsh.sftpReady && (
                          <button
                            className={`tb-btn ${activeSftpState.follow ? "btn-active" : ""}`}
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
                          className="tb-btn"
                          title="Reconnect this SSH pane"
                          onClick={handleReconnectActiveSsh}
                        >
                          Reconnect
                        </button>
                      </div>
                      {activeSsh.sftpReady && (
                        <div
                          className="follow-status"
                          style={{ marginTop: 4 }}
                          title={activeSftpState.followStatus}
                        >
                          {activeSftpState.followStatus}
                        </div>
                      )}
                    </div>

                    {activeSsh.sftpReady && (
                      <>
                        <div className="panel-toolbar">
                          <button
                            className="tb-btn"
                            title="Up"
                            onClick={() =>
                              void loadSftpDir(
                                activeStats.backendPaneId,
                                activeStats.epoch,
                                parentDir(activeSftpState.path),
                                { pauseFollow: true }
                              )
                            }
                          >
                            ↑
                          </button>
                          <input
                            className="input-sm"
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
                            className="tb-btn"
                            title="Refresh"
                            onClick={() =>
                              void loadSftpDir(
                                activeStats.backendPaneId,
                                activeStats.epoch,
                                activeSftpState.path
                              )
                            }
                          >
                            ↻
                          </button>
                        </div>

                        <div className="panel-toolbar">
                          <button className="tb-btn btn-primary" onClick={() => void handleUploadFile()}>
                            Upload
                          </button>
                          <button
                            className="tb-btn"
                            title="Create remote directory"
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
                            + Folder
                          </button>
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
                        </div>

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
                          <div className="error-box">{activeSftpState.error}</div>
                        )}

                        <div className="list-scroll">
                          {activeSftpState.loading ? (
                            <div className="empty-hint">Loading directory...</div>
                          ) : (
                            activeSftpState.entries.map((entry) => (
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
                                  <span>{entry.kind === "dir" ? "📁" : "📄"}</span>
                                  <span className="file-name">{entry.display_name}</span>
                                  <span className="file-size">
                                    {entry.kind === "dir" ? "" : formatBytes(entry.size)}
                                  </span>
                                </button>
                                {entry.kind !== "dir" && (
                                  <>
                                    {settings.remoteEditExplicitOverwrite && (
                                      <button
                                        className="icon-btn"
                                        title="Edit in Local Editor (M5 Atomic Save Back)"
                                        onClick={() => void handleOpenForEdit(entry)}
                                      >
                                        📝
                                      </button>
                                    )}
                                    <button
                                      className="icon-btn"
                                      title="Download"
                                      onClick={() => void handleDownloadEntry(entry)}
                                    >
                                      ⬇
                                    </button>
                                  </>
                                )}
                                <button
                                  className="icon-btn"
                                  title="Rename"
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
                                  ✎
                                </button>
                                <button
                                  className="icon-btn"
                                  title="Delete"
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
                                  ×
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="empty-hint">
                    Select or connect an SSH tab to automatically link its SFTP file browser.
                  </div>
                )}
              </div>
            )}
          </aside>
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
                  controller={controller}
                  onFocus={(pid) => {
                    setTabs((prev) =>
                      prev.map((t) => (t.id === tab.id ? { ...t, activePaneId: pid } : t))
                    );
                  }}
                  onSplit={(pid, dir) => splitPane(tab.id, pid, dir)}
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
      </div>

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
                  checked={settings.remoteEditExplicitOverwrite}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      remoteEditExplicitOverwrite: e.target.checked,
                    }))
                  }
                />
                Enable Remote Edit &amp; Explicit Atomic Save Back (M5)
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
