import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { PaneStats, TerminalController } from "./terminalController";

type SplitDirection = "none" | "horizontal" | "vertical";

interface TabModel {
  id: string;
  title: string;
  split: SplitDirection;
  panes: string[];
  activePaneId: string;
}

let seq = 1;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

function PaneSurface({
  paneId,
  isActive,
  visible,
  controller,
  onFocus,
}: {
  paneId: string;
  isActive: boolean;
  visible: boolean;
  controller: TerminalController;
  onFocus: (paneId: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    void controller.attachPane(paneId, el);
  }, [controller, paneId]);

  useEffect(() => {
    if (!visible) return;
    const rafId = requestAnimationFrame(() => {
      controller.fitPane(paneId);
      if (isActive) {
        controller.focusPane(paneId);
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [controller, isActive, paneId, visible]);

  return (
    <div
      className={`pane-surface ${isActive ? "pane-active" : "pane-inactive"}`}
      data-pane-id={paneId}
      onMouseDown={() => {
        onFocus(paneId);
        controller.focusPane(paneId);
      }}
    >
      <div className="pane-host" ref={hostRef} />
    </div>
  );
}

export function App() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [optionAsMeta, setOptionAsMeta] = useState(false);
  const [statsMap, setStatsMap] = useState<Record<string, PaneStats>>({});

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
      title: "Local zsh 1",
      split: "none",
      panes: ["pane-1"],
      activePaneId: "pane-1",
    },
  ]);
  const [activeTabId, setActiveTabId] = useState("tab-1");

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activePaneId = activeTab?.activePaneId ?? "";
  const activeStats = activePaneId ? statsMap[activePaneId] : undefined;
  const activeRenderer = activeStats?.rendererMode ?? controller.getRendererMode(activePaneId);

  const createNewTab = useCallback(() => {
    const tabId = nextId("tab");
    const paneId = nextId("pane");
    setTabs((prev) => [
      ...prev,
      {
        id: tabId,
        title: `Local zsh ${prev.length + 1}`,
        split: "none",
        panes: [paneId],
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
          if (tab.panes.length >= 2) {
            return { ...tab, split: direction };
          }
          const secondPane = nextId("pane");
          return {
            ...tab,
            split: direction,
            panes: [...tab.panes, secondPane],
            activePaneId: secondPane,
          };
        })
      );
    },
    [activeTabId]
  );

  // Keep side effects (disposePane, statsMap cleanup) strictly outside React setTabs updater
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
      const remaining = tab.panes.filter((p) => p !== paneToClose);
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id ? { ...t, split: "none", panes: remaining, activePaneId: remaining[0] } : t
        )
      );
      return;
    }

    if (tabs.length === 1) {
      const freshPane = nextId("pane");
      setTabs([{ ...tab, panes: [freshPane], activePaneId: freshPane, split: "none" }]);
      return;
    }

    const nextTabs = tabs.filter((t) => t.id !== tab.id);
    const fallbackTab = nextTabs[Math.max(0, idx - 1)];
    setTabs(nextTabs);
    setActiveTabId(fallbackTab.id);
  }, [activeTabId, controller, tabs]);

  const setActivePaneInTab = useCallback((tabId: string, paneId: string) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId } : t)));
  }, []);

  const menuActionsRef = useRef({ createNewTab, splitActiveTab, closeActivePane });
  menuActionsRef.current = { createNewTab, splitActiveTab, closeActivePane };

  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    void listen<string>("harborterm://menu-action", (event) => {
      switch (event.payload) {
        case "new-tab":
          menuActionsRef.current.createNewTab();
          break;
        case "split-horizontal":
          menuActionsRef.current.splitActiveTab("horizontal");
          break;
        case "split-vertical":
          menuActionsRef.current.splitActiveTab("vertical");
          break;
        case "close-pane":
          menuActionsRef.current.closeActivePane();
          break;
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlistenFn = fn;
      }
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
    return () => {
      controller.disposeAll();
    };
  }, [controller]);

  const handleToggleWebgl = () => {
    if (!activePaneId) return;
    const isCurrentlyWebgl = activeRenderer === "webgl";
    controller.toggleWebgl(activePaneId, !isCurrentlyWebgl);
  };

  const handleToggleOptionMeta = () => {
    const next = !optionAsMeta;
    setOptionAsMeta(next);
    controller.setOptionAsMeta(next);
  };

  return (
    <div className="app-shell">
      <header className="titlebar" data-tauri-drag-region>
        <div className="traffic-light-spacer" />
        <button
          className="tb-btn"
          title="Toggle Sidebar (⌘\)"
          onClick={() => setSidebarOpen((v) => !v)}
        >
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
          <button className="tb-btn" title="New Tab (⌘T)" onClick={createNewTab}>
            +
          </button>
        </div>
        <div className="tb-actions">
          <button
            className="tb-btn"
            onClick={() => splitActiveTab("horizontal")}
            title="Split Horizontal (⌘D)"
          >
            ◫
          </button>
          <button
            className="tb-btn"
            onClick={() => splitActiveTab("vertical")}
            title="Split Vertical (⇧⌘D)"
          >
            ⬓
          </button>
          <button className="tb-btn" onClick={handleToggleWebgl}>
            WebGL: {activeRenderer === "webgl" ? "ON" : "OFF"}
          </button>
          <button className="tb-btn" onClick={handleToggleOptionMeta}>
            Opt=Meta: {optionAsMeta ? "ON" : "OFF"}
          </button>
        </div>
      </header>

      <div className="workspace">
        {sidebarOpen && (
          <aside className="sidebar">
            <div className="sidebar-section">
              <div className="sidebar-title">HARBORTERM M0-A</div>
              <p className="sidebar-note">
                Raw Binary IPC + Atomic Budget + Verified ACK + Local PTY
              </p>
            </div>
            <div className="sidebar-section">
              <div className="sidebar-title">ACTIVE PANE</div>
              <div className="metric-row">
                <span>UI Pane</span>
                <code>{activePaneId || "-"}</code>
              </div>
              <div className="metric-row">
                <span>Backend ID</span>
                <code>{activeStats?.backendPaneId ?? "-"}</code>
              </div>
              <div className="metric-row">
                <span>Renderer</span>
                <code>{activeRenderer}</code>
              </div>
              <div className="metric-row">
                <span>RX Bytes</span>
                <code>{activeStats?.receivedBytes ?? 0}</code>
              </div>
              <div className="metric-row">
                <span>Parsed Bytes</span>
                <code>{activeStats?.parsedBytes ?? 0}</code>
              </div>
              <div className="metric-row">
                <span>ACK Committed</span>
                <code>{activeStats?.ackCommittedBytes ?? 0}</code>
              </div>
            </div>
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
                {tab.panes.map((paneId) => (
                  <PaneSurface
                    key={paneId}
                    paneId={paneId}
                    isActive={isTabVisible && tab.activePaneId === paneId}
                    visible={isTabVisible}
                    controller={controller}
                    onFocus={(pid) => setActivePaneInTab(tab.id, pid)}
                  />
                ))}
              </div>
            );
          })}
        </main>
      </div>
    </div>
  );
}
