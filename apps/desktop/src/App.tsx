import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AuthMethodKind,
  PaneStats,
  SshConnectSpec,
  TerminalController,
  ThemeMode,
} from "./terminalController";
import {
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

interface RemoteEditHandle {
  edit_id: number;
  pane_id: number;
  epoch: number;
  display_name: string;
  remote_path: string;
  local_path: string;
  initial_sha256: string;
}

interface SaveEditResult {
  bytes_written: number;
  new_sha256: string;
  modified_changed: boolean;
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
  const [optionAsMeta, setOptionAsMeta] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>("dark");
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

  // Password / Passphrase connect modal (supports target + optional jump secret + macOS Keychain)
  const [connectPromptProfile, setConnectPromptProfile] = useState<SshProfile | null>(null);
  const [connectPromptMode, setConnectPromptMode] = useState<"tab" | "split">("tab");
  const [connectSecret, setConnectSecret] = useState("");
  const [connectJumpSecret, setConnectJumpSecret] = useState("");
  const [saveToKeychain, setSaveToKeychain] = useState(false);

  // Host key verification modal (B01) & Keyboard-interactive / OTP modal (B08/B09)
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);
  const [kbdChallenge, setKbdChallenge] = useState<KbdChallenge | null>(null);
  const [kbdAnswers, setKbdAnswers] = useState<string[]>([]);

  // SFTP inline modal (mkdir / rename / delete confirmation) & M5 Remote Edit sessions
  const [sftpAction, setSftpAction] = useState<
    | { kind: "mkdir"; value: string }
    | { kind: "rename"; entry: RemoteEntry; value: string }
    | { kind: "delete"; entry: RemoteEntry }
    | null
  >(null);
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

  // M4: Linked SFTP state + OSC 7 auto-follow + Drag & Drop
  const [sftpPath, setSftpPath] = useState("/");
  const [sftpPathInput, setSftpPathInput] = useState("/");
  const [sftpEntries, setSftpEntries] = useState<RemoteEntry[]>([]);
  const [sftpError, setSftpError] = useState<string | null>(null);
  const [sftpLoading, setSftpLoading] = useState(false);
  const [transfer, setTransfer] = useState<TransferProgressEvent | null>(null);
  const [sftpFollow, setSftpFollow] = useState(true);
  const [followStatus, setFollowStatus] = useState("OSC 7 Ready");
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

  // Apply Light/Dark theme to root & xterm
  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    controller.setTheme(themeMode);
  }, [controller, themeMode]);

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
      setTransfer(ev.payload.done ? null : ev.payload);
    });
    return () => {
      void unlistenHk.then((f) => f());
      void unlistenKbd.then((f) => f());
      void unlistenTx.then((f) => f());
    };
  }, []);

  const loadSftpDir = useCallback(
    async (backendPaneId: number, epoch: number, dir: string, silentError = false) => {
      setSftpLoading(true);
      if (!silentError) setSftpError(null);
      try {
        const res = await invoke<{ canonical_dir: string; entries: RemoteEntry[] }>("sftp_list", {
          paneId: backendPaneId,
          epoch,
          remoteDir: dir,
        });
        setSftpPath(res.canonical_dir);
        setSftpPathInput(res.canonical_dir);
        setSftpEntries(res.entries);
        return true;
      } catch (e) {
        if (!silentError) setSftpError(String(e));
        return false;
      } finally {
        setSftpLoading(false);
      }
    },
    []
  );

  // M4: Safe OSC 7 directory auto-follow (never opens new connections or executes commands)
  osc7CallbackRef.current = (uiPaneId: string, _oscHost: string, oscPath: string) => {
    if (uiPaneId !== activePaneId) return;
    if (!sftpFollow) {
      setFollowStatus("Paused (manual)");
      return;
    }
    if (!activeStats || activeStats.kind !== "ssh" || !activeSsh?.sftpReady) return;
    if (oscPath === sftpPath) return;
    void loadSftpDir(activeStats.backendPaneId, activeStats.epoch, oscPath, true).then((ok) => {
      setFollowStatus(ok ? `OSC 7: ${oscPath}` : `OSC 7 ignored (unreadable)`);
    });
  };

  // Auto-sync SFTP sidebar when focusing a connected SSH pane
  useEffect(() => {
    if (activeStats?.kind === "ssh" && activeStats.backendPaneId > 0 && activeSsh?.sftpReady) {
      setSidebarMode("sftp");
      setFollowStatus(sftpFollow ? "OSC 7 Ready" : "Paused (manual)");
      void loadSftpDir(
        activeStats.backendPaneId,
        activeStats.epoch,
        activeSsh.initialRemoteDir || "."
      );
    }
  }, [
    activeStats?.kind,
    activeStats?.backendPaneId,
    activeStats?.epoch,
    activeSsh?.sftpReady,
    activeSsh?.initialRemoteDir,
    loadSftpDir,
    sftpFollow,
  ]);

  // M4: Finder native drag-and-drop upload with explicit host:dir target banner
  const uploadTargetRef = useRef<{
    ready: boolean;
    paneId: number;
    epoch: number;
    remoteDir: string;
  }>({ ready: false, paneId: 0, epoch: 0, remoteDir: "/" });
  uploadTargetRef.current = {
    ready: Boolean(activeStats?.kind === "ssh" && activeSsh?.sftpReady && activeStats.backendPaneId > 0),
    paneId: activeStats?.backendPaneId ?? 0,
    epoch: activeStats?.epoch ?? 0,
    remoteDir: sftpPath,
  };

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent(async (event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          if (uploadTargetRef.current.ready) setDragHovering(true);
        } else if (payload.type === "leave") {
          setDragHovering(false);
        } else if (payload.type === "drop") {
          setDragHovering(false);
          const target = uploadTargetRef.current;
          if (!target.ready || payload.paths.length === 0) return;
          setSftpError(null);
          for (const localPath of payload.paths) {
            try {
              await invoke("sftp_upload", {
                paneId: target.paneId,
                epoch: target.epoch,
                localPath,
                remoteDir: target.remoteDir,
              });
            } catch (e) {
              setSftpError(`Upload failed: ${String(e)}`);
              break;
            }
          }
          await loadSftpDir(target.paneId, target.epoch, target.remoteDir);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [loadSftpDir]);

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
      host: profile.host,
      port: profile.port,
      username: profile.username,
      auth_method: profile.auth_method,
      key_path: profile.key_path ?? undefined,
      secret,
      jump_profile_id: profile.jump_profile_id ?? undefined,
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
        host: profile.host,
        port: profile.port,
        username: profile.username,
        auth_method: profile.auth_method,
        key_path: profile.key_path ?? undefined,
        secret,
        jump_profile_id: profile.jump_profile_id ?? undefined,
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

      controller.disposePane(paneToClose);
      setStatsMap((prev) => {
        const next = { ...prev };
        delete next[paneToClose];
        return next;
      });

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
    [controller, tabs]
  );

  const closeActivePane = useCallback(() => {
    if (!activeTab) return;
    closePaneInTab(activeTab.id, activeTab.activePaneId);
  }, [activeTab, closePaneInTab]);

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

  const menuRef = useRef({ createLocalTab, splitActiveTab, closeActivePane, openFindBar });
  menuRef.current = { createLocalTab, splitActiveTab, closeActivePane, openFindBar };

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

  // Global shortcuts (Cmd+\, Cmd+F, Cmd+1..9)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && findOpen) {
        e.preventDefault();
        closeFindBar();
        return;
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      const lower = e.key.toLowerCase();
      if (e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (lower === "f") {
        e.preventDefault();
        openFindBar();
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
  }, [closeFindBar, findOpen, openFindBar, tabs]);

  // M3: Multi-line paste safety confirmation for terminal targets
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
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
  }, []);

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

  const handleUploadFile = async () => {
    if (!activeStats || activeStats.kind !== "ssh") return;
    const selected = await openDialog({ multiple: false, directory: false });
    if (typeof selected !== "string") return;
    setSftpError(null);
    try {
      await invoke("sftp_upload", {
        paneId: activeStats.backendPaneId,
        epoch: activeStats.epoch,
        localPath: selected,
        remoteDir: sftpPath,
      });
      await loadSftpDir(activeStats.backendPaneId, activeStats.epoch, sftpPath);
    } catch (e) {
      setSftpError(String(e));
    }
  };

  const handleDownloadEntry = async (entry: RemoteEntry) => {
    if (!activeStats || activeStats.kind !== "ssh") return;
    const targetPath = await saveDialog({ defaultPath: entry.display_name });
    if (!targetPath) return;
    setSftpError(null);
    try {
      await invoke("sftp_download", {
        paneId: activeStats.backendPaneId,
        epoch: activeStats.epoch,
        entryId: entry.entry_id,
        localPath: targetPath,
      });
    } catch (e) {
      setSftpError(String(e));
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
    if (!activeStats || activeStats.kind !== "ssh") return;
    setSftpError(null);
    setEditNotice(null);
    try {
      const handle = await invoke<RemoteEditHandle>("sftp_open_for_edit", {
        paneId: activeStats.backendPaneId,
        epoch: activeStats.epoch,
        entryId: entry.entry_id,
      });
      setActiveEdits((prev) => [...prev, handle]);
      setEditNotice(`Opened ${handle.display_name} in local editor. Click "Save Back" when done.`);
    } catch (e) {
      setSftpError(String(e));
    }
  };

  const handleSaveEdit = async (handle: RemoteEditHandle, forceOverwrite = false) => {
    setSftpError(null);
    setEditNotice(null);
    try {
      const res = await invoke<SaveEditResult>("sftp_save_edited", {
        paneId: handle.pane_id,
        epoch: handle.epoch,
        editId: handle.edit_id,
        forceOverwrite,
      });
      if (!res.modified_changed) {
        setEditNotice(`No local changes detected in ${handle.display_name}.`);
      } else {
        setEditNotice(`Saved ${handle.display_name} (${formatBytes(res.bytes_written)}) safely.`);
        if (activeStats && activeStats.backendPaneId === handle.pane_id) {
          await loadSftpDir(activeStats.backendPaneId, activeStats.epoch, sftpPath);
        }
      }
    } catch (e) {
      const msg = String(e);
      if (!forceOverwrite && msg.includes("REMOTE_MODIFIED_CONFLICT")) {
        setEditConflict({ handle, message: msg });
      } else {
        setSftpError(msg);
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

  const handleConfirmSftpAction = async () => {
    if (!sftpAction || !activeStats || activeStats.kind !== "ssh") return;
    const action = sftpAction;
    setSftpAction(null);
    setSftpError(null);
    try {
      if (action.kind === "mkdir") {
        await invoke("sftp_mkdir", {
          paneId: activeStats.backendPaneId,
          epoch: activeStats.epoch,
          remoteDir: sftpPath,
          name: action.value,
        });
      } else if (action.kind === "rename") {
        await invoke("sftp_rename", {
          paneId: activeStats.backendPaneId,
          epoch: activeStats.epoch,
          entryId: action.entry.entry_id,
          newName: action.value,
        });
      } else if (action.kind === "delete") {
        await invoke("sftp_delete", {
          paneId: activeStats.backendPaneId,
          epoch: activeStats.epoch,
          entryId: action.entry.entry_id,
        });
      }
      await loadSftpDir(activeStats.backendPaneId, activeStats.epoch, sftpPath);
    } catch (e) {
      setSftpError(String(e));
    }
  };

  const handleReconnectActiveSsh = useCallback(() => {
    if (!activeTab || !activePaneId || !activeSsh) return;
    // Replace the active SSH pane with a fresh pane ID carrying the same connection spec
    const findPane = (node: SplitNode): PaneDescriptor | null => {
      if (node.type === "pane") return node.pane.id === activePaneId ? node.pane : null;
      return findPane(node.first) ?? findPane(node.second);
    };
    const current = findPane(activeTab.root);
    if (!current || current.kind !== "ssh" || !current.sshSpec) return;

    const freshId = nextId("pane");
    const freshPane: PaneDescriptor = { ...current, id: freshId };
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
  }, [activePaneId, activeSsh, activeTab, controller]);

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

  const triggerProfileConnect = async (p: SshProfile, mode: "tab" | "split" = "tab") => {
    const jumpProfile = p.jump_profile_id ? profileById.get(p.jump_profile_id) : undefined;
    let targetHasSaved = false;
    let jumpHasSaved = false;
    if (p.auth_method === "password") {
      targetHasSaved = await invoke<boolean>("has_profile_secret", { profileId: p.id }).catch(
        () => false
      );
    }
    if (jumpProfile?.auth_method === "password") {
      jumpHasSaved = await invoke<boolean>("has_profile_secret", {
        profileId: jumpProfile.id,
      }).catch(() => false);
    }
    const needsSecret =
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
              <button
                key={tab.id}
                className={`tab-item ${tab.id === activeTab?.id ? "tab-active" : ""}`}
                onClick={() => setActiveTabId(tab.id)}
              >
                {tab.title}
                {paneTotal > 1 ? ` (${paneTotal})` : ""}
              </button>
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
            onClick={() => {
              const next = !optionAsMeta;
              setOptionAsMeta(next);
              controller.setOptionAsMeta(next);
            }}
          >
            Opt=Meta: {optionAsMeta ? "ON" : "OFF"}
          </button>
          <button
            className="tb-btn"
            onClick={() => setThemeMode((m) => (m === "dark" ? "light" : "dark"))}
            title="Toggle Light / Dark Theme"
          >
            {themeMode === "dark" ? "☾ Dark" : "☀ Light"}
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
                                    </div>
                                    <div className="session-sub">
                                      {p.username}@{p.host}:{p.port}
                                    </div>
                                  </button>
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
                {activeStats?.kind === "ssh" && activeSsh ? (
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
                            className={`tb-btn ${sftpFollow ? "btn-active" : ""}`}
                            onClick={() => {
                              const next = !sftpFollow;
                              setSftpFollow(next);
                              setFollowStatus(next ? "OSC 7 Ready" : "Paused (manual)");
                            }}
                          >
                            Follow: {sftpFollow ? "ON" : "OFF"}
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
                        <div className="follow-status" style={{ marginTop: 4 }} title={followStatus}>
                          {followStatus}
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
                                parentDir(sftpPath)
                              )
                            }
                          >
                            ↑
                          </button>
                          <input
                            className="input-sm"
                            value={sftpPathInput}
                            onChange={(e) => setSftpPathInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                void loadSftpDir(
                                  activeStats.backendPaneId,
                                  activeStats.epoch,
                                  sftpPathInput
                                );
                              }
                            }}
                          />
                          <button
                            className="tb-btn"
                            title="Refresh"
                            onClick={() =>
                              void loadSftpDir(activeStats.backendPaneId, activeStats.epoch, sftpPath)
                            }
                          >
                            ↻
                          </button>
                        </div>

                        <div className="panel-toolbar">
                          <button className="tb-btn btn-primary" onClick={handleUploadFile}>
                            Upload
                          </button>
                          <button
                            className="tb-btn"
                            title="Create remote directory"
                            onClick={() => setSftpAction({ kind: "mkdir", value: "" })}
                          >
                            + Folder
                          </button>
                          {transfer && (
                            <button
                              className="tb-btn"
                              onClick={() =>
                                void invoke("sftp_cancel", { paneId: activeStats.backendPaneId })
                              }
                            >
                              Cancel
                            </button>
                          )}
                        </div>

                        {transfer && (
                          <div className="transfer-bar">
                            {transfer.direction}: {transfer.file_name} ({formatBytes(transfer.bytes_transferred)})
                          </div>
                        )}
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
                        {sftpError && <div className="error-box">{sftpError}</div>}

                        <div className="list-scroll">
                          {sftpLoading ? (
                            <div className="empty-hint">Loading directory...</div>
                          ) : (
                            sftpEntries.map((entry) => (
                              <div key={entry.entry_id} className="file-row">
                                <button
                                  className="file-main"
                                  onClick={() => {
                                    if (entry.kind === "dir") {
                                      const next = sftpPath.endsWith("/")
                                        ? `${sftpPath}${entry.display_name}`
                                        : `${sftpPath}/${entry.display_name}`;
                                      void loadSftpDir(
                                        activeStats.backendPaneId,
                                        activeStats.epoch,
                                        next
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
                                    <button
                                      className="icon-btn"
                                      title="Edit in Local Editor (M5)"
                                      onClick={() => void handleOpenForEdit(entry)}
                                    >
                                      📝
                                    </button>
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
                                  onClick={() => setSftpAction({ kind: "delete", entry })}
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
              Drop to upload → {activeSsh.username}@{activeSsh.host}:{sftpPath}
            </strong>
            <span>Files will be uploaded safely via the active SSH/SFTP transport.</span>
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

      {/* Password / Passphrase Prompt Modal (never saved to SQLite) */}
      {connectPromptProfile && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Connect to {connectPromptProfile.name}</h3>
            <p>
              {connectPromptProfile.username}@{connectPromptProfile.host}:{connectPromptProfile.port}
              {promptJumpProfile ? ` (via ${promptJumpProfile.name})` : ""}
            </p>
            {promptJumpProfile?.auth_method === "password" && (
              <input
                type="password"
                className="input-sm"
                placeholder={`Jump host password (${promptJumpProfile.username}@${promptJumpProfile.host})`}
                value={connectJumpSecret}
                onChange={(e) => setConnectJumpSecret(e.target.value)}
              />
            )}
            {connectPromptProfile.auth_method === "password" && (
              <input
                type="password"
                autoFocus
                className="input-sm"
                placeholder="Target password (not stored in SQLite)"
                value={connectSecret}
                onChange={(e) => setConnectSecret(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const p = connectPromptProfile;
                    const mode = connectPromptMode;
                    const sec = connectSecret;
                    const jSec = connectJumpSecret;
                    setConnectPromptProfile(null);
                    setConnectSecret("");
                    setConnectJumpSecret("");
                    if (mode === "split") openSshInSplit(p, sec, jSec || undefined);
                    else openSshTab(p, sec, jSec || undefined);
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

      {/* SFTP mkdir / rename / delete confirmation modal */}
      {sftpAction && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>
              {sftpAction.kind === "mkdir"
                ? "New Remote Folder"
                : sftpAction.kind === "rename"
                ? `Rename ${sftpAction.entry.display_name}`
                : `Delete ${sftpAction.entry.display_name}?`}
            </h3>
            {sftpAction.kind === "delete" ? (
              <p>
                This will permanently remove <strong>{sftpAction.entry.display_name}</strong> on{" "}
                {activeSsh?.host} (directories must be empty; no recursive delete).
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

      {/* M5: Remote Edit Version Conflict Guard Modal */}
      {editConflict && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Remote File Conflict Detected</h3>
            <p>{editConflict.message}</p>
            <p>
              To protect against silent data loss, HarborTerm blocked the save. Your local edited
              copy is preserved.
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
