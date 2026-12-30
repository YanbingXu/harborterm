import React, { useMemo, useState } from "react";
import { HistoryEntry, SnippetEntry } from "./historyStore";
import { IconClose, IconHistory, IconPlus, IconTrash } from "./icons";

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
  onClose,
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
      <div className="drawer-header">
        <span className="drawer-title">
          <IconHistory size={14} />
          <span>{tab === "history" ? "历史命令" : "常用片段"}</span>
        </span>
        <button className="icon-btn" title="关闭抽屉 (⇧⌘H)" onClick={onClose}>
          <IconClose size={12} />
        </button>
      </div>

      <div className="segmented-wrap">
        <div className="segmented-control">
          <button
            className={`seg-btn ${tab === "history" ? "active" : ""}`}
            onClick={() => setTab("history")}
          >
            历史 ({filteredHistory.length})
          </button>
          <button
            className={`seg-btn ${tab === "snippets" ? "active" : ""}`}
            onClick={() => setTab("snippets")}
          >
            片段 ({snippets.length})
          </button>
        </div>
      </div>

      <div className="drawer-toolbar">
        <input
          className="input-sm"
          placeholder={tab === "history" ? "过滤历史命令..." : "搜索常用片段..."}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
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

      {tab === "history" ? (
        <>
          <div className="drawer-subbar">
            <span>单击填入 · 点 ▶ 执行</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button
                className="link-btn"
                onClick={() => setScope((s) => (s === "session" ? "all" : "session"))}
              >
                {scope === "session" ? "当前会话" : "全部"}
              </button>
              {history.length > 0 && (
                <button className="link-btn danger" onClick={onClearHistory}>
                  清空
                </button>
              )}
            </div>
          </div>
          <div className="list-scroll drawer-list">
            {filteredHistory.length === 0 ? (
              <div className="empty-hint">
                {shellIntegrationActive ? (
                  <>
                    Shell 集成已就绪（仅当前会话内存保存，关闭标签自动清空）。在终端执行普通命令后会自动记录在这里，无回显密码与 OTP 不会被采集。
                  </>
                ) : isRemoteSsh ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span>
                      当前远端会话未启用 Shell 集成（OSC 633）。为防无回显密码/OTP 泄漏，不会被动采集按键。可复制下方 1 行命令到远端终端启用（仅内存记录）：
                    </span>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="tb-btn"
                        onClick={() => handleCopyIntegration("bash")}
                      >
                        复制 Bash 启用命令
                      </button>
                      <button
                        className="tb-btn"
                        onClick={() => handleCopyIntegration("zsh")}
                      >
                        复制 zsh 启用命令
                      </button>
                    </div>
                    {copiedHint && (
                      <span style={{ color: "var(--accent)", fontSize: 11 }}>{copiedHint}</span>
                    )}
                  </div>
                ) : (
                  <>
                    等待本地 Shell 集成初始化完成… 也可直接切到「片段」页维护常用命令。
                  </>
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
                      <div style={{ display: "inline-flex", gap: 4 }}>
                        <button
                          className="icon-btn"
                          title="立即执行该命令"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRunCommand(item.command);
                          }}
                        >
                          ▶
                        </button>
                        <button
                          className={`icon-btn ${pinned ? "fav-on" : ""}`}
                          title={pinned ? "已收藏到常用片段" : "收藏为常用片段"}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (!pinned) onPinToSnippet(item.command);
                          }}
                        >
                          {pinned ? "★" : "☆"}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <>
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
          <div className="drawer-subbar">
            <span>单击填入 · 点 ▶ 执行</span>
          </div>
          <div className="list-scroll drawer-list">
            {filteredSnippets.length === 0 ? (
              <div className="empty-hint">
                暂无常用片段。点右上角 + 新建常用命令片段。
              </div>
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
                    <div style={{ display: "inline-flex", gap: 4 }}>
                      <button
                        className="icon-btn"
                        title="立即执行该片段"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRunCommand(s.command);
                        }}
                      >
                        ▶
                      </button>
                      <button
                        className="icon-btn hover-only"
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
                  <div className="history-cmd">{s.command}</div>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </aside>
  );
};
