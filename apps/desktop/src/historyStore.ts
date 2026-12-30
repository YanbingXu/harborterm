export interface HistoryEntry {
  id: string;
  command: string;
  sessionKey: string;
  sessionTitle: string;
  paneId?: string;
  timestamp: number;
}

export interface SnippetEntry {
  id: string;
  label: string;
  command: string;
}

const LEGACY_HISTORY_KEY = "harborterm.history.v1";
const SNIPPETS_KEY = "harborterm.snippets.v1";
const MAX_HISTORY = 300;
const MAX_COMMAND_LEN = 1000;

const SENSITIVE_PATTERN =
  /(password|passwd|secret|api[_-]?key|token|bearer|authorization|sudo\s+-S|export\s+\w*(KEY|TOKEN|SECRET|PASS))/i;

/**
 * One-line opt-in Shell Integration snippets for remote Bash / zsh hosts.
 * Uses standard OSC 633;E (VS Code / modern terminal convention) and skips
 * multiline commands or leading-space commands.
 */
export const REMOTE_BASH_INTEGRATION_SNIPPET =
  `__ht_preexec() { local c="$BASH_COMMAND"; [[ -z "$c" || "$c" == *$'\\n'* || "$c" == ' '* || "$c" == __ht_* ]] && return; c="\${c//\\\\/\\\\\\\\}"; c="\${c//;/\\\\x3b}"; printf '\\033]633;E;%s\\007' "$c"; }; trap '__ht_preexec' DEBUG; PROMPT_COMMAND="\${PROMPT_COMMAND:+\$PROMPT_COMMAND; }printf '\\033]633;P;ShellIntegration=1\\007'"`;

export const REMOTE_ZSH_INTEGRATION_SNIPPET =
  `autoload -Uz add-zsh-hook; __ht_preexec() { local c="$1"; [[ -z "$c" || "$c" == *$'\\n'* || "$c" == ' '* ]] && return; c="\${c//\\\\/\\\\\\\\}"; c="\${c//;/\\\\x3b}"; builtin printf '\\033]633;E;%s\\007' "$c"; }; __ht_precmd() { builtin printf '\\033]633;P;ShellIntegration=1\\007'; }; add-zsh-hook preexec __ht_preexec; add-zsh-hook precmd __ht_precmd`;

export function isSensitiveCommand(cmd: string): boolean {
  return SENSITIVE_PATTERN.test(cmd);
}

/**
 * H02 / CH07 invariant: Refuse any control character (CR, LF, ESC, NUL, DEL, etc.)
 * so "click to fill" can NEVER execute a command unexpectedly or inject ANSI escapes.
 */
export function sanitizeCommandForFill(raw: string): string | null {
  if (!raw || raw.length > MAX_COMMAND_LEN) return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type Osc633Event =
  | { kind: "ready" }
  | { kind: "command"; command: string };

/**
 * Parse standard OSC 633 shell integration payloads (`E;<cmd>` and `P;...`).
 * Remote OSC data is strictly untrusted: reject multiline, control chars,
 * oversized payloads, or sensitive-looking strings.
 */
export function parseOsc633Payload(data: string): Osc633Event | null {
  if (!data) return null;
  if (data.startsWith("P;") || data === "A" || data === "B" || data === "C" || data.startsWith("D")) {
    return { kind: "ready" };
  }
  if (!data.startsWith("E;")) return null;
  let encoded = data.slice(2);
  // Some shells append `;nonce` after the command; keep only the first field
  const semi = encoded.indexOf(";");
  if (semi !== -1) {
    encoded = encoded.slice(0, semi);
  }
  if (!encoded || encoded.length > MAX_COMMAND_LEN * 2) return null;

  // Unescape OSC 633 escapes: \x3b -> ;, \\ -> \; reject \x0a / \x0d / \n
  let decoded = "";
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i];
    if (ch === "\\" && i + 1 < encoded.length) {
      const next = encoded[i + 1];
      if (next === "\\") {
        decoded += "\\";
        i += 1;
      } else if (next === "x" && i + 3 < encoded.length) {
        const hex = encoded.slice(i + 2, i + 4);
        const code = Number.parseInt(hex, 16);
        if (Number.isNaN(code) || code < 0x20 || code === 0x7f) {
          return null;
        }
        decoded += String.fromCharCode(code);
        i += 3;
      } else {
        return null;
      }
    } else {
      decoded += ch;
    }
  }

  const safe = sanitizeCommandForFill(decoded);
  if (!safe || safe.length < 2) return null;
  if (isSensitiveCommand(safe)) return null;
  return { kind: "command", command: safe };
}

/**
 * H02 invariant: Auto-collected history stays strictly in memory and is NEVER
 * persisted to localStorage. Clear any legacy persisted history key on startup.
 */
export function clearLegacyPersistedHistory(): void {
  try {
    window.localStorage.removeItem(LEGACY_HISTORY_KEY);
  } catch {
    // ignore storage errors
  }
}

export function recordHistoryCommand(
  prev: HistoryEntry[],
  command: string,
  sessionKey: string,
  sessionTitle: string,
  paneId?: string
): HistoryEntry[] {
  const safe = sanitizeCommandForFill(command);
  if (!safe || safe.length < 2) return prev;
  if (isSensitiveCommand(safe)) return prev;
  const deduped = prev.filter(
    (item) => !(item.command === safe && item.sessionKey === sessionKey)
  );
  return [
    {
      id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      command: safe,
      sessionKey,
      sessionTitle,
      paneId,
      timestamp: Date.now(),
    },
    ...deduped,
  ].slice(0, MAX_HISTORY);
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
