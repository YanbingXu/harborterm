import React, { useEffect, useMemo, useRef, useState } from "react";
import { SnippetEntry } from "./historyStore";
import { IconSearch } from "./icons";

export interface PaletteProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  jumpName?: string;
  color?: string;
}

export interface PaletteAction {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  profiles: PaletteProfile[];
  actions: PaletteAction[];
  snippets: SnippetEntry[];
  onClose: () => void;
  onConnectProfile: (profileId: string, mode: "tab" | "split") => void;
  onRunSnippet: (cmd: string) => void;
}

type PaletteEntry =
  | {
      kind: "profile";
      id: string;
      title: string;
      subtitle: string;
      color?: string;
      profileId: string;
    }
  | {
      kind: "snippet";
      id: string;
      title: string;
      subtitle: string;
      command: string;
    }
  | {
      kind: "action";
      id: string;
      title: string;
      subtitle: string;
      run: () => void;
    };

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  profiles,
  actions,
  snippets,
  onClose,
  onConnectProfile,
  onRunSnippet,
}) => {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const { profileItems, snippetItems, actionItems, flatItems } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pOut: PaletteEntry[] = [];
    const sOut: PaletteEntry[] = [];
    const aOut: PaletteEntry[] = [];

    for (const p of profiles) {
      const hay = `${p.name} ${p.username}@${p.host}:${p.port} ${p.jumpName ?? ""}`.toLowerCase();
      if (!q || hay.includes(q)) {
        pOut.push({
          kind: "profile",
          id: `p-${p.id}`,
          title: p.name,
          subtitle: `${p.username}@${p.host}:${p.port}`,
          color: p.color,
          profileId: p.id,
        });
      }
    }

    for (const s of snippets) {
      const hay = `${s.label} ${s.command}`.toLowerCase();
      if (!q || hay.includes(q)) {
        sOut.push({
          kind: "snippet",
          id: `s-${s.id}`,
          title: s.label,
          subtitle: s.command,
          command: s.command,
        });
      }
    }

    for (const a of actions) {
      const hay = `${a.label} ${a.shortcut ?? ""}`.toLowerCase();
      if (!q || hay.includes(q)) {
        aOut.push({
          kind: "action",
          id: `a-${a.id}`,
          title: a.label,
          subtitle: a.shortcut ?? "",
          run: a.run,
        });
      }
    }

    const cappedProfiles = pOut.slice(0, 12);
    const cappedSnippets = sOut.slice(0, 8);
    const cappedActions = aOut.slice(0, 8);

    return {
      profileItems: cappedProfiles,
      snippetItems: cappedSnippets,
      actionItems: cappedActions,
      flatItems: [...cappedProfiles, ...cappedSnippets, ...cappedActions],
    };
  }, [actions, profiles, query, snippets]);

  useEffect(() => {
    if (selectedIdx >= flatItems.length) {
      setSelectedIdx(Math.max(0, flatItems.length - 1));
    }
  }, [flatItems.length, selectedIdx]);

  if (!open) return null;

  const executeEntry = (entry: PaletteEntry | undefined, altKey: boolean) => {
    if (!entry) return;
    onClose();
    if (entry.kind === "profile") {
      onConnectProfile(entry.profileId, altKey ? "split" : "tab");
    } else if (entry.kind === "snippet") {
      onRunSnippet(entry.command);
    } else {
      entry.run();
    }
  };

  let runningIndex = 0;

  const renderGroup = (title: string, entries: PaletteEntry[]) => {
    if (entries.length === 0) return null;
    return (
      <div key={title}>
        <div className="palette-group-title">{title}</div>
        {entries.map((item) => {
          const idx = runningIndex++;
          return (
            <button
              key={item.id}
              className={`palette-row ${idx === selectedIdx ? "selected" : ""}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={(e) => executeEntry(item, e.altKey)}
            >
              <span className="palette-row-left">
                {item.kind === "profile" && (
                  <span
                    className="tab-dot"
                    style={{ background: item.color ?? "var(--accent)", opacity: 1 }}
                  />
                )}
                <span className="palette-row-title">{item.title}</span>
              </span>
              {item.subtitle && <span className="palette-row-sub">{item.subtitle}</span>}
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div className="modal-backdrop palette-backdrop" onClick={onClose}>
      <div className="palette-card" onClick={(e) => e.stopPropagation()}>
        <div className="palette-input-row">
          <IconSearch size={15} />
          <input
            ref={inputRef}
            className="palette-input"
            placeholder="搜索会话、片段或命令..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => (flatItems.length ? (i + 1) % flatItems.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) =>
                  flatItems.length ? (i - 1 + flatItems.length) % flatItems.length : 0
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeEntry(flatItems[selectedIdx], e.altKey);
              }
            }}
          />
          <span className="palette-esc">ESC</span>
        </div>

        <div className="palette-list">
          {flatItems.length === 0 ? (
            <div className="empty-hint" style={{ padding: "16px 12px" }}>
              无匹配结果
            </div>
          ) : (
            <>
              {renderGroup("会话", profileItems)}
              {renderGroup("片段", snippetItems)}
              {renderGroup("动作", actionItems)}
            </>
          )}
        </div>

        <div className="palette-footer">↵ 新标签连接 · ⌥↵ 分屏打开 · ↑↓ 选择</div>
      </div>
    </div>
  );
};
