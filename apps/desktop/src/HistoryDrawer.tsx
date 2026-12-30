import React, { useMemo, useState } from "react";
import { HistoryEntry, SnippetEntry } from "./historyStore";
import {
  IconInsert,
  IconPlay,
  IconPlus,
  IconSearch,
  IconStar,
  IconStarFilled,
  IconTrash,
} from "./icons";

interface HistoryDrawerProps {
  open: boolean;
  sessionKey: string;
  shellIntegrationActive: boolean;
  isRemoteSsh: boolean;
  history: HistoryEntry[];
  snippets: SnippetEntry[];
  onClose: () => void;
  onFillCommand: (cmd: string) => void;
  onRunCommand: (cmd: string) => void;
  onPinToSnippet: (cmd: string) => void;
  onAddSnippet: (label: string, command: string) => void;
  onDeleteSnippet: (id: string) => void;
  onClearHistory: () => void;
  onCopyRemoteIntegration: (shell: "bash" | "zsh") => void;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

export const HistoryDrawer: React.FC<HistoryDrawerProps> = ({
  open,
  sessionKey,
  shellIntegrationActive,
  isRemoteSsh,
  history,
  snippets,
  onFillCommand,
  onRunCommand,
  onPinToSnippet,
  onAddSnippet,
  onDeleteSnippet,
  onClearHistory,
  onCopyRemoteIntegration,
}) => {
  const [tab, setTab] = useState<"history" | "snippets">("history");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"session" | "all">("session");
  const [showAddSnippet, setShowAddSnippet] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newCmd, setNewCmd] = useState("");
  const [copiedHint, setCopiedHint] = useState<string | null>(null);

  const handleCopyIntegration = (shell: "bash" | "zsh") => {
    onCopyRemoteIntegration(shell);
    setCopiedHint(`已复制 ${shell} 启用命令，右键粘贴到远端终端即可生效`);
    window.setTimeout(() => setCopiedHint(null), 3500);
  };

  const filteredHistory = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((item) => {
      if (scope === "session" && item.sessionKey !== sessionKey) return false;
      if (!q) return true;
      return item.command.toLowerCase().includes(q);
    });
  }, [history, query, scope, sessionKey]);

  const filteredSnippets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snippets.filter(
      (s) => !q || s.label.toLowerCase().includes(q) || s.command.toLowerCase().includes(q)
    );
  }, [snippets, query]);

  if (!open) return null;

  const snippetCmdSet = new Set(snippets.map((s) => s.command));

  const submitSnippet = () => {
    const cmd = newCmd.trim();
    if (!cmd) return;
    onAddSnippet(newLabel.trim() || cmd.slice(0, 28), cmd);
    setNewLabel("");
    setNewCmd("");
    setShowAddSnippet(false);
  };

  return (
    <aside className="history-drawer">
      <div className="drawer-top">
        <div className="segmented-control">
          <button
            className={`seg-btn ${tab === "history" ? "active" : ""}`}
            onClick={() => setTab("history")}
          >
            历史
          </button>
          <button
            className={`seg-btn ${tab === "snippets" ? "active" : ""}`}
            onClick={() => setTab("snippets")}
          >
            片段
          </button>
        </div>

        <div className="drawer-search-row">
          <div className="search-input-wrap">
            <span className="search-input-icon">
              <IconSearch size={12} />
            </span>
            <input
              className="input-sm"
              placeholder={tab === "history" ? "过滤历史" : "过滤片段"}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {tab === "snippets" && (
            <button
              className="tb-icon-btn"
              title="新增常用命令片段"
              onClick={() => setShowAddSnippet((v) => !v)}
            >
              <IconPlus size={14} />
            </button>
          )}
        </div>
      </div>

      {tab === "history" ? (
        <div className="list-scroll">
          {filteredHistory.length === 0 ? (
            <div className="empty-hint">
              {shellIntegrationActive ? (
                <>
                  Shell 集成已就绪（仅当前会话内存保留）。执行普通命令后会自动显示在此，无回显密码与 OTP 不会被采集。
                </>
              ) : isRemoteSsh ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <span>
                    当前远端未启用 Shell 集成（OSC 633）。为防无回显密码/OTP 泄漏，不会被动采集按键。可复制下方 1 行命令到远端启用：
                  </span>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button className="tb-btn" onClick={() => handleCopyIntegration("bash")}>
                      复制 Bash
                    </button>
                    <button className="tb-btn" onClick={() => handleCopyIntegration("zsh")}>
                      复制 zsh
                    </button>
                  </div>
                  {copiedHint && (
                    <span style={{ color: "var(--accent)", fontSize: 11 }}>{copiedHint}</span>
                  )}
                </div>
              ) : (
                <>等待本地 Shell 集成初始化… 也可切到「片段」维护常用命令。</>
              )}
            </div>
          ) : (
            filteredHistory.map((item) => {
              const pinned = snippetCmdSet.has(item.command);
              return (
                <div
                  key={item.id}
                  className="history-item"
                  onClick={() => onFillCommand(item.command)}
                  title="单击填入终端命令行（不自动回车）"
                >
                  <div className="history-cmd">{item.command}</div>
                  <div className="history-meta">
                    <span>
                      {scope === "all" ? `${item.sessionTitle} · ` : ""}
                      {formatRelativeTime(item.timestamp)}
                    </span>
                    <div className="hover-actions">
                      <button
                        className="icon-btn"
                        title="填入命令行"
                        onClick={(e) => {
                          e.stopPropagation();
                          onFillCommand(item.command);
                        }}
                      >
                        <IconInsert size={12} />
                      </button>
                      <button
                        className="icon-btn"
                        title="立即执行"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRunCommand(item.command);
                        }}
                      >
                        <IconPlay size={11} />
                      </button>
                      <button
                        className={`icon-btn ${pinned ? "fav-on" : ""}`}
                        title={pinned ? "已收藏到片段" : "收藏为片段"}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!pinned) onPinToSnippet(item.command);
                        }}
                      >
                        {pinned ? <IconStarFilled size={12} /> : <IconStar size={12} />}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="list-scroll">
          {showAddSnippet && (
            <div className="snippet-form">
              <input
                className="input-sm"
                placeholder="名称（如：构建项目）"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
              />
              <textarea
                className="input-sm snippet-textarea"
                rows={2}
                placeholder="命令内容（如：cmake --build build -j16）"
                value={newCmd}
                onChange={(e) => setNewCmd(e.target.value)}
              />
              <div className="form-row">
                <button className="tb-btn btn-primary" onClick={submitSnippet}>
                  保存
                </button>
                <button className="tb-btn" onClick={() => setShowAddSnippet(false)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {filteredSnippets.length === 0 ? (
            <div className="empty-hint">暂无常用片段。点击右上角 + 新增。</div>
          ) : (
            filteredSnippets.map((s) => (
              <div
                key={s.id}
                className="history-item"
                onClick={() => onFillCommand(s.command)}
                title="单击填入终端命令行（不自动回车）"
              >
                <div className="snippet-label-row">
                  <span className="snippet-label">{s.label}</span>
                  <div className="hover-actions">
                    <button
                      className="icon-btn"
                      title="填入命令行"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFillCommand(s.command);
                      }}
                    >
                      <IconInsert size={12} />
                    </button>
                    <button
                      className="icon-btn"
                      title="立即执行"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRunCommand(s.command);
                      }}
                    >
                      <IconPlay size={11} />
                    </button>
                    <button
                      className="icon-btn danger"
                      title="删除片段"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteSnippet(s.id);
                      }}
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                </div>
                <div className="snippet-cmd-sub">{s.command}</div>
              </div>
            ))
          )}
        </div>
      )}

      <div className="drawer-footer">
        <span className="drawer-status">
          <span
            className={`drawer-status-dot ${shellIntegrationActive ? "ready" : ""}`}
          />
          <span>
            {shellIntegrationActive ? "Shell 已集成 · 仅内存" : isRemoteSsh ? "未启用集成" : "初始化中"}
          </span>
        </span>
        {tab === "history" && (
          <div className="drawer-footer-actions">
            <button
              className="link-btn"
              onClick={() => setScope((s) => (s === "session" ? "all" : "session"))}
            >
              {scope === "session" ? "本会话" : "全部"}
            </button>
            {history.length > 0 && (
              <button className="link-btn danger" onClick={onClearHistory}>
                清空
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
