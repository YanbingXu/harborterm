import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AuthMethodKind,
  PaneKind,
  PaneStats,
  SshConnectSpec,
  TerminalController,
} from "./terminalController";

type SplitDirection = "none" | "horizontal" | "vertical";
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
}

interface PaneDescriptor {
  id: string;
  kind: PaneKind;
  sshSpec?: SshConnectSpec;
}

interface TabModel {
  id: string;
  title: string;
  split: SplitDirection;
  panes: PaneDescriptor[];
  activePaneId: string;
}

interface HostKeyPrompt {
  challenge_id: number;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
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
  controller,
  onFocus,
}: {
  pane: PaneDescriptor;
  isActive: boolean;
  visible: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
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
      <div className="pane-host" ref={hostRef} />
    </div>
  );
}

export function App() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("sessions");
  const [optionAsMeta, setOptionAsMeta] = useState(false);
  const [statsMap, setStatsMap] = useState<Record<string, PaneStats>>({});

  // SQLite Profiles
  const [profiles, setProfiles] = useState<SshProfile[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [showNewProfile, setShowNewProfile] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftHost, setDraftHost] = useState("");
  const [draftPort, setDraftPort] = useState("22");
  const [draftUser, setDraftUser] = useState("");
  const [draftAuth, setDraftAuth] = useState<AuthMethodKind>("key_file");
  const [draftKeyPath, setDraftKeyPath] = useState("");

  // Password / Passphrase connect modal
  const [connectPromptProfile, setConnectPromptProfile] = useState<SshProfile | null>(null);
  const [connectSecret, setConnectSecret] = useState("");

  // Host key verification modal (B01)
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);

  // Linked SFTP state
  const [sftpPath, setSftpPath] = useState("/");
  const [sftpPathInput, setSftpPathInput] = useState("/");
  const [sftpEntries, setSftpEntries] = useState<RemoteEntry[]>([]);
  const [sftpError, setSftpError] = useState<string | null>(null);
  const [sftpLoading, setSftpLoading] = useState(false);
  const [transfer, setTransfer] = useState<TransferProgressEvent | null>(null);

  const controllerRef = useRef<TerminalController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new TerminalController((uiPaneId, stats) => {
      setStatsMap((prev) => ({ ...prev, [uiPaneId]: stats }));
    });
  }
  const controller = controllerRef.current;

  const [tabs, setTabs] = useState<TabModel[]>(() => [
    {
      id: "tab-1",
      title: "Local zsh",
      split: "none",
      panes: [{ id: "pane-1", kind: "local" }],
      activePaneId: "pane-1",
    },
  ]);
  const [activeTabId, setActiveTabId] = useState("tab-1");

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activePaneId = activeTab?.activePaneId ?? "";
  const activeStats = activePaneId ? statsMap[activePaneId] : undefined;
  const activeRenderer = activeStats?.rendererMode ?? controller.getRendererMode(activePaneId);
  const activeSsh = activeStats?.sshInfo;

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

  // Listen to backend host-key verification & transfer progress events
  useEffect(() => {
    const unlistenHk = listen<HostKeyPrompt>("harborterm://host-key-prompt", (ev) => {
      setHostKeyPrompt(ev.payload);
    });
    const unlistenTx = listen<TransferProgressEvent>("harborterm://transfer-progress", (ev) => {
      setTransfer(ev.payload.done ? null : ev.payload);
    });
    return () => {
      void unlistenHk.then((f) => f());
      void unlistenTx.then((f) => f());
    };
  }, []);

  const loadSftpDir = useCallback(
    async (backendPaneId: number, epoch: number, dir: string) => {
      setSftpLoading(true);
      setSftpError(null);
      try {
        const res = await invoke<{ canonical_dir: string; entries: RemoteEntry[] }>("sftp_list", {
          paneId: backendPaneId,
          epoch,
          remoteDir: dir,
        });
        setSftpPath(res.canonical_dir);
        setSftpPathInput(res.canonical_dir);
        setSftpEntries(res.entries);
      } catch (e) {
        setSftpError(String(e));
      } finally {
        setSftpLoading(false);
      }
    },
    []
  );

  // Auto-sync SFTP sidebar when focusing a connected SSH pane
  useEffect(() => {
    if (activeStats?.kind === "ssh" && activeStats.backendPaneId > 0 && activeSsh?.sftpReady) {
      setSidebarMode("sftp");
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
  ]);

  const createLocalTab = useCallback(() => {
    const tabId = nextId("tab");
    const paneId = nextId("pane");
    setTabs((prev) => [
      ...prev,
      {
        id: tabId,
        title: `Local zsh ${prev.length + 1}`,
        split: "none",
        panes: [{ id: paneId, kind: "local" }],
        activePaneId: paneId,
      },
    ]);
    setActiveTabId(tabId);
  }, []);

  const openSshTab = useCallback((profile: SshProfile, secret?: string) => {
    const tabId = nextId("tab");
    const paneId = nextId("pane");
    const spec: SshConnectSpec = {
      host: profile.host,
      port: profile.port,
      username: profile.username,
      auth_method: profile.auth_method,
      key_path: profile.key_path ?? undefined,
      secret,
    };
    setTabs((prev) => [
      ...prev,
      {
        id: tabId,
        title: profile.name || `${profile.username}@${profile.host}`,
        split: "none",
        panes: [{ id: paneId, kind: "ssh", sshSpec: spec }],
        activePaneId: paneId,
      },
    ]);
    setActiveTabId(tabId);
  }, []);

  const splitActiveTab = useCallback(
    (direction: "horizontal" | "vertical") => {
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== activeTabId) return tab;
          if (tab.panes.length >= 2) return { ...tab, split: direction };
          const secondPane: PaneDescriptor = { id: nextId("pane"), kind: "local" };
          return {
            ...tab,
            split: direction,
            panes: [...tab.panes, secondPane],
            activePaneId: secondPane.id,
          };
        })
      );
    },
    [activeTabId]
  );

  const closeActivePane = useCallback(() => {
    const idx = tabs.findIndex((t) => t.id === activeTabId);
    if (idx === -1) return;
    const tab = tabs[idx];
    const paneToClose = tab.activePaneId;

    controller.disposePane(paneToClose);
    setStatsMap((prev) => {
      const next = { ...prev };
      delete next[paneToClose];
      return next;
    });

    if (tab.panes.length > 1) {
      const remaining = tab.panes.filter((p) => p.id !== paneToClose);
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, split: "none", panes: remaining, activePaneId: remaining[0].id }
            : t
        )
      );
      return;
    }

    if (tabs.length === 1) {
      const fresh: PaneDescriptor = { id: nextId("pane"), kind: "local" };
      setTabs([{ ...tab, title: "Local zsh", panes: [fresh], activePaneId: fresh.id, split: "none" }]);
      return;
    }

    const nextTabs = tabs.filter((t) => t.id !== tab.id);
    const fallbackTab = nextTabs[Math.max(0, idx - 1)];
    setTabs(nextTabs);
    setActiveTabId(fallbackTab.id);
  }, [activeTabId, controller, tabs]);

  const menuRef = useRef({ createLocalTab, splitActiveTab, closeActivePane });
  menuRef.current = { createLocalTab, splitActiveTab, closeActivePane };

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
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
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
  }, [tabs]);

  useEffect(() => {
    return () => controller.disposeAll();
  }, [controller]);

  const handleSaveProfile = async () => {
    if (!draftHost.trim() || !draftUser.trim()) return;
    const profile: SshProfile = {
      id: `prof-${Date.now()}`,
      name: draftName.trim() || `${draftUser.trim()}@${draftHost.trim()}`,
      group_name: "Default",
      host: draftHost.trim(),
      port: Number(draftPort) || 22,
      username: draftUser.trim(),
      auth_method: draftAuth,
      key_path: draftAuth === "key_file" ? draftKeyPath.trim() || null : null,
      favorite: false,
    };
    await invoke("upsert_profile", { profile });
    setShowNewProfile(false);
    setDraftName("");
    setDraftHost("");
    setDraftPort("22");
    setDraftUser("");
    setDraftKeyPath("");
    await reloadProfiles();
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

  const filteredProfiles = profiles.filter((p) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      p.host.toLowerCase().includes(q) ||
      p.username.toLowerCase().includes(q)
    );
  });

  const parentDir = (dir: string) => {
    if (dir === "/" || !dir) return "/";
    const trimmed = dir.endsWith("/") ? dir.slice(0, -1) : dir;
    const idx = trimmed.lastIndexOf("/");
    return idx <= 0 ? "/" : trimmed.slice(0, idx);
  };

  return (
    <div className="app-shell">
      <header className="titlebar" data-tauri-drag-region>
        <div className="traffic-light-spacer" />
        <button className="tb-btn" title="Toggle Sidebar (⌘\)" onClick={() => setSidebarOpen((v) => !v)}>
          ☰
        </button>
        <div className="tab-strip">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              className={`tab-item ${tab.id === activeTab?.id ? "tab-active" : ""}`}
              onClick={() => setActiveTabId(tab.id)}
            >
              {tab.title}
            </button>
          ))}
          <button className="tb-btn" title="New Local Tab (⌘T)" onClick={createLocalTab}>
            +
          </button>
        </div>
        <div className="tb-actions">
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
                </div>

                {showNewProfile && (
                  <div className="profile-form">
                    <input
                      className="input-sm"
                      placeholder="Display Name"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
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
                  {filteredProfiles.length === 0 ? (
                    <div className="empty-hint">No SSH profiles yet. Click "+ SSH" to add one.</div>
                  ) : (
                    filteredProfiles.map((p) => (
                      <div key={p.id} className="session-row">
                        <button
                          className="session-main"
                          onClick={() => {
                            if (p.auth_method === "password") {
                              setConnectPromptProfile(p);
                              setConnectSecret("");
                            } else {
                              openSshTab(p);
                            }
                          }}
                        >
                          <div className="session-name">{p.name}</div>
                          <div className="session-sub">
                            {p.username}@{p.host}:{p.port}
                          </div>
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
                    ))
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
                            Upload File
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
                                  <button
                                    className="icon-btn"
                                    title="Download"
                                    onClick={() => void handleDownloadEntry(entry)}
                                  >
                                    ⬇
                                  </button>
                                )}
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
          {tabs.map((tab) => {
            const isTabVisible = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className={`tab-workspace split-${tab.split}`}
                style={{ display: isTabVisible ? "flex" : "none" }}
              >
                {tab.panes.map((pane) => (
                  <PaneSurface
                    key={pane.id}
                    pane={pane}
                    isActive={isTabVisible && tab.activePaneId === pane.id}
                    visible={isTabVisible}
                    controller={controller}
                    onFocus={(pid) =>
                      setTabs((prev) =>
                        prev.map((t) => (t.id === tab.id ? { ...t, activePaneId: pid } : t))
                      )
                    }
                  />
                ))}
              </div>
            );
          })}
        </main>
      </div>

      {connectPromptProfile && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>SSH Authentication</h3>
            <p>
              Enter password for{" "}
              <code>
                {connectPromptProfile.username}@{connectPromptProfile.host}:{connectPromptProfile.port}
              </code>
            </p>
            <input
              className="input-sm"
              type="password"
              autoFocus
              placeholder="Password"
              value={connectSecret}
              onChange={(e) => setConnectSecret(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const p = connectPromptProfile;
                  const s = connectSecret;
                  setConnectPromptProfile(null);
                  setConnectSecret("");
                  openSshTab(p, s);
                }
              }}
            />
            <div className="modal-actions">
              <button
                className="tb-btn btn-primary"
                onClick={() => {
                  const p = connectPromptProfile;
                  const s = connectSecret;
                  setConnectPromptProfile(null);
                  setConnectSecret("");
                  openSshTab(p, s);
                }}
              >
                Connect
              </button>
              <button className="tb-btn" onClick={() => setConnectPromptProfile(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {hostKeyPrompt && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3>Verify Host Fingerprint</h3>
            <p>
              First time connecting to{" "}
              <code>
                {hostKeyPrompt.host}:{hostKeyPrompt.port}
              </code>{" "}
              ({hostKeyPrompt.algorithm}):
            </p>
            <div className="fingerprint-box">{hostKeyPrompt.fingerprint}</div>
            <div className="modal-actions">
              <button
                className="tb-btn btn-primary"
                onClick={() => void handleAnswerHostKey("accept_and_save")}
              >
                Trust &amp; Save
              </button>
              <button className="tb-btn" onClick={() => void handleAnswerHostKey("accept_once")}>
                Trust Once
              </button>
              <button className="tb-btn btn-danger" onClick={() => void handleAnswerHostKey("reject")}>
                Reject
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
