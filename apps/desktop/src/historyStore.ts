export interface HistoryEntry {
  id: string;
  command: string;
  sessionKey: string;
  sessionTitle: string;
  timestamp: number;
}

export interface SnippetEntry {
  id: string;
  label: string;
  command: string;
}

const HISTORY_KEY = "harborterm.history.v1";
const SNIPPETS_KEY = "harborterm.snippets.v1";
const MAX_HISTORY = 300;

const SENSITIVE_PATTERN =
  /(password|passwd|secret|api[_-]?key|token|bearer|authorization|sudo\s+-S|export\s+\w*(KEY|TOKEN|SECRET|PASS))/i;

export function isSensitiveCommand(cmd: string): boolean {
  return SENSITIVE_PATTERN.test(cmd);
}

export function loadHistory(): HistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is HistoryEntry =>
          x &&
          typeof x.id === "string" &&
          typeof x.command === "string" &&
          typeof x.sessionKey === "string" &&
          typeof x.timestamp === "number"
      )
      .slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

export function saveHistory(items: HistoryEntry[]): void {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, MAX_HISTORY)));
  } catch {
    // ignore quota errors
  }
}

export function recordHistoryCommand(
  prev: HistoryEntry[],
  command: string,
  sessionKey: string,
  sessionTitle: string
): HistoryEntry[] {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 1000) return prev;
  if (isSensitiveCommand(trimmed)) return prev;
  const deduped = prev.filter(
    (item) => !(item.command === trimmed && item.sessionKey === sessionKey)
  );
  const next: HistoryEntry[] = [
    {
      id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      command: trimmed,
      sessionKey,
      sessionTitle,
      timestamp: Date.now(),
    },
    ...deduped,
  ].slice(0, MAX_HISTORY);
  saveHistory(next);
  return next;
}

export function loadSnippets(): SnippetEntry[] {
  try {
    const raw = window.localStorage.getItem(SNIPPETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is SnippetEntry =>
        x && typeof x.id === "string" && typeof x.label === "string" && typeof x.command === "string"
    );
  } catch {
    return [];
  }
}

export function saveSnippets(items: SnippetEntry[]): void {
  try {
    window.localStorage.setItem(SNIPPETS_KEY, JSON.stringify(items));
  } catch {
    // ignore quota errors
  }
}

/**
 * Lightweight per-pane line buffer that tracks typed commands until Enter (\r/\n),
 * ignoring escape sequences and clearing on Ctrl+C / Ctrl+U / Ctrl+D.
 */
export class CommandInputTracker {
  private buffers = new Map<string, string>();

  feed(paneId: string, data: string): string[] {
    const completed: string[] = [];
    // Skip pure ANSI escape sequences (arrows, home/end, mouse, etc.)
    if (data.startsWith("\x1b")) return completed;

    let buf = this.buffers.get(paneId) ?? "";
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      const code = ch.charCodeAt(0);
      if (ch === "\r" || ch === "\n") {
        const cmd = buf.trim();
        if (cmd.length > 0) completed.push(cmd);
        buf = "";
      } else if (code === 0x03 || code === 0x04 || code === 0x15) {
        // Ctrl+C, Ctrl+D, Ctrl+U
        buf = "";
      } else if (code === 0x7f || code === 0x08) {
        // Backspace
        buf = buf.slice(0, -1);
      } else if (code >= 0x20) {
        if (buf.length < 1000) buf += ch;
      }
    }
    this.buffers.set(paneId, buf);
    return completed;
  }

  deletePane(paneId: string): void {
    this.buffers.delete(paneId);
  }
}
