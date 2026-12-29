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
  | { kind: "profile"; id: string; title: string; subtitle: string; badge?: string; profileId: string }
  | { kind: "action"; id: string; title: string; subtitle: string; shortcut?: string; run: () => void }
  | { kind: "snippet"; id: string; title: string; subtitle: string; command: string };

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

  const items = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteEntry[] = [];

    for (const p of profiles) {
      const hay = `${p.name} ${p.username}@${p.host}:${p.port} ${p.jumpName ?? ""}`.toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({
          kind: "profile",
          id: `p-${p.id}`,
          title: p.name,
          subtitle: `${p.username}@${p.host}:${p.port}`,
          badge: p.jumpName ? `via ${p.jumpName}` : "SSH",
          profileId: p.id,
        });
      }
    }

    for (const s of snippets) {
      const hay = `${s.label} ${s.command}`.toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({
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
        out.push({
          kind: "action",
          id: `a-${a.id}`,
          title: a.label,
          subtitle: "快捷动作",
          shortcut: a.shortcut,
          run: a.run,
        });
      }
    }

    return out.slice(0, 24);
  }, [actions, profiles, query, snippets]);

  useEffect(() => {
    if (selectedIdx >= items.length) {
      setSelectedIdx(Math.max(0, items.length - 1));
    }
  }, [items.length, selectedIdx]);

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

  return (
    <div className="modal-backdrop palette-backdrop" onClick={onClose}>
      <div className="palette-card" onClick={(e) => e.stopPropagation()}>
        <div className="palette-input-row">
          <IconSearch size={15} />
          <input
            ref={inputRef}
            className="palette-input"
            placeholder="搜索 SSH 会话、常用片段或快捷动作…（⌥Enter 分屏打开）"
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
                setSelectedIdx((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeEntry(items[selectedIdx], e.altKey);
              }
            }}
          />
          <kbd className="palette-kbd">ESC</kbd>
        </div>

        <div className="palette-list">
          {items.length === 0 ? (
            <div className="empty-hint" style={{ padding: "16px 12px" }}>
              无匹配结果
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                className={`palette-row ${idx === selectedIdx ? "selected" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={(e) => executeEntry(item, e.altKey)}
              >
                <div className="palette-row-main">
                  <span className="palette-row-title">{item.title}</span>
                  <span className="palette-row-sub">{item.subtitle}</span>
                </div>
                <span className="palette-row-tag">
                  {item.kind === "profile"
                    ? item.badge
                    : item.kind === "snippet"
                    ? "片段"
                    : item.shortcut || "动作"}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
