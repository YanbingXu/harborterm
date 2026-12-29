import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { ITheme, Terminal } from "@xterm/xterm";
import type { CursorStyle } from "./settings";

const FRAME_HEADER_LEN = 36;
const STATS_THROTTLE_MS = 100;
const MAX_OSC7_BYTES = 4096;
const INPUT_CHUNK_BYTES = 32 * 1024;
const MAX_ACK_RETRIES = 3;

export type RendererMode = "default" | "webgl" | "fallback-default";
export type PaneKind = "local" | "ssh";
export type AuthMethodKind = "password" | "key_file" | "agent";
export type ThemeMode = "dark" | "light";

export interface TerminalAppearanceOptions {
  theme: ITheme;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  optionAsMeta: boolean;
}

const DARK_THEME: ITheme = {
  background: "#16181d",
  foreground: "#e6edf3",
  cursor: "#58a6ff",
  selectionBackground: "rgba(88, 166, 255, 0.35)",
};

/**
 * P0-1: Only `profile_id` + optional ephemeral one-shot secrets are passed to Rust.
 * Authoritative host/port/username/auth_method/key_path/jump_profile_id are derived
 * strictly from backend SQLite ProfileStore.
 */
export interface SshConnectSpec {
  profile_id: string;
  displayLabel: string;
  secret?: string;
  jump_secret?: string;
}

export interface SshPaneConnected {
  pane_id: number;
  epoch: number;
  stream_generation: number;
  host: string;
  port: number;
  username: string;
  sftp_ready: boolean;
  sftp_status_note: string;
  initial_remote_dir: string;
}

interface CreatedPane {
  pane_id: number;
  epoch: number;
  stream_generation: number;
}

interface BackendFlowMetrics {
  sent_bytes: number;
  ack_committed_bytes: number;
  unacked_bytes: number;
  discarded_bytes: number;
  paused: boolean;
}

export interface PaneStats {
  kind: PaneKind;
  backendPaneId: number;
  epoch: number;
  rendererMode: RendererMode;
  receivedBytes: number;
  parsedBytes: number;
  ackCommittedBytes: number;
  sshInfo?: {
    host: string;
    port: number;
    username: string;
    sftpReady: boolean;
    sftpStatusNote: string;
    initialRemoteDir: string;
  };
  error?: string;
}

interface ManagedPane {
  uiPaneId: string;
  kind: PaneKind;
  backendPaneId: number;
  epoch: number;
  streamGeneration: number;
  term: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  webglAddon: WebglAddon | null;
  rendererMode: RendererMode;
  resizeObserver: ResizeObserver | null;
  decoder: TextDecoder;
  receivedBytes: number;
  parsedBytes: number;
  ackCommittedBytes: number;
  pendingAckOffset: number;
  ackInFlight: boolean;
  ackFailures: number;
  ackStopped: boolean;
  ackRetryTimer: number | null;
  statsTimer: number | null;
  sshInfo?: PaneStats["sshInfo"];
  error?: string;
  disposed: boolean;
}

const textEncoder = new TextEncoder();

export function parseOsc7Uri(raw: string): { host: string; path: string } | null {
  if (!raw || raw.length > MAX_OSC7_BYTES) return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "file:") return null;
    const decoded = decodeURIComponent(url.pathname);
    if (!decoded || !decoded.startsWith("/")) return null;
    if (/[\x00-\x1f\x7f]/.test(decoded)) return null;
    return {
      host: url.hostname || "",
      path: decoded,
    };
  } catch {
    return null;
  }
}

const ANSI_SPLIT_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const LOG_ERROR_RE = /\b(ERROR|FATAL|FAILED|PANIC|CRITICAL)\b/g;
const LOG_WARN_RE = /\b(WARN|WARNING)\b/g;
const LINK_TOKEN_RE =
  /(https?:\/\/[^\s"'<>)\]]+)|((?:^|[\s:'"(=])(\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*))/g;

function highlightPlainLogText(text: string): string {
  const segments = text.split(ANSI_SPLIT_RE);
  let changed = false;
  for (let i = 0; i < segments.length; i += 2) {
    const seg = segments[i];
    if (!seg) continue;
    const next = seg
      .replace(LOG_ERROR_RE, "\x1b[1;31m$1\x1b[0m")
      .replace(LOG_WARN_RE, "\x1b[33m$1\x1b[0m");
    if (next !== seg) {
      segments[i] = next;
      changed = true;
    }
  }
  return changed ? segments.join("") : text;
}

export class TerminalController {
  private panes = new Map<string, ManagedPane>();
  private appearance: TerminalAppearanceOptions = {
    theme: DARK_THEME,
    fontFamily: '"SF Mono", "JetBrains Mono", Menlo, "PingFang SC", monospace',
    fontSize: 13,
    lineHeight: 1.35,
    cursorStyle: "block",
    cursorBlink: true,
    optionAsMeta: false,
  };
  private onStatsChange?: (uiPaneId: string, stats: PaneStats) => void;
  private onOsc7Cwd?: (uiPaneId: string, host: string, path: string) => void;
  private onUserInput?: (uiPaneId: string, data: string) => void;
  private onRightClickPaste?: (uiPaneId: string) => void;
  private onLinkActivate?: (uiPaneId: string, kind: "url" | "path", value: string) => void;
  private copyOnSelect = false;
  private rightClickPaste = false;
  private logHighlight = true;

  constructor(
    onStatsChange?: (uiPaneId: string, stats: PaneStats) => void,
    onOsc7Cwd?: (uiPaneId: string, host: string, path: string) => void,
    onUserInput?: (uiPaneId: string, data: string) => void,
    onRightClickPaste?: (uiPaneId: string) => void,
    onLinkActivate?: (uiPaneId: string, kind: "url" | "path", value: string) => void
  ) {
    this.onStatsChange = onStatsChange;
    this.onOsc7Cwd = onOsc7Cwd;
    this.onUserInput = onUserInput;
    this.onRightClickPaste = onRightClickPaste;
    this.onLinkActivate = onLinkActivate;
  }

  setInteractionOptions(opts: {
    copyOnSelect: boolean;
    rightClickPaste: boolean;
    logHighlight: boolean;
  }): void {
    this.copyOnSelect = opts.copyOnSelect;
    this.rightClickPaste = opts.rightClickPaste;
    this.logHighlight = opts.logHighlight;
  }

  clearTerminal(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed) return;
    pane.term.clear();
    pane.term.focus();
  }

  sendRawInput(uiPaneId: string, data: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed || pane.backendPaneId === 0 || !data) return;
    this.writeEncodedInput(pane, data);
  }

  applyAppearance(opts: TerminalAppearanceOptions): void {
    const layoutChanged =
      opts.fontFamily !== this.appearance.fontFamily ||
      opts.fontSize !== this.appearance.fontSize ||
      opts.lineHeight !== this.appearance.lineHeight;
    this.appearance = { ...opts };
    for (const pane of this.panes.values()) {
      if (pane.disposed) continue;
      pane.term.options.theme = opts.theme;
      pane.term.options.fontFamily = opts.fontFamily;
      pane.term.options.fontSize = opts.fontSize;
      pane.term.options.lineHeight = opts.lineHeight;
      pane.term.options.cursorStyle = opts.cursorStyle;
      pane.term.options.cursorBlink = opts.cursorBlink;
      pane.term.options.macOptionIsMeta = opts.optionAsMeta;
      if (layoutChanged) {
        this.fitAndSync(pane);
      }
    }
  }

  setOptionAsMeta(enabled: boolean): void {
    this.appearance.optionAsMeta = enabled;
    for (const pane of this.panes.values()) {
      pane.term.options.macOptionIsMeta = enabled;
    }
  }

  getRendererMode(uiPaneId: string): RendererMode {
    return this.panes.get(uiPaneId)?.rendererMode ?? "default";
  }

  findNext(uiPaneId: string, query: string, caseSensitive = false): boolean {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed || !query) return false;
    return pane.searchAddon.findNext(query, { caseSensitive });
  }

  findPrevious(uiPaneId: string, query: string, caseSensitive = false): boolean {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed || !query) return false;
    return pane.searchAddon.findPrevious(query, { caseSensitive });
  }

  clearSearch(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed) return;
    pane.searchAddon.clearDecorations();
  }

  pasteText(uiPaneId: string, text: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed || !text) return;
    pane.term.paste(text);
    pane.term.focus();
  }

  async attachPane(
    uiPaneId: string,
    container: HTMLElement,
    kind: PaneKind,
    sshSpec?: SshConnectSpec
  ): Promise<void> {
    const existing = this.panes.get(uiPaneId);
    if (existing) {
      if (existing.term.element && existing.term.element.parentElement !== container) {
        container.innerHTML = "";
        container.appendChild(existing.term.element);
        existing.resizeObserver?.disconnect();
        const ro = new ResizeObserver(() => {
          if (!existing.disposed && container.clientWidth > 0 && container.clientHeight > 0) {
            this.fitAndSync(existing);
          }
        });
        ro.observe(container);
        existing.resizeObserver = ro;
      }
      this.fitAndSync(existing);
      return;
    }

    const term = new Terminal({
      fontFamily: this.appearance.fontFamily,
      fontSize: this.appearance.fontSize,
      lineHeight: this.appearance.lineHeight,
      scrollback: 10000,
      cursorStyle: this.appearance.cursorStyle,
      cursorBlink: this.appearance.cursorBlink,
      macOptionIsMeta: this.appearance.optionAsMeta,
      allowProposedApi: false,
      theme: this.appearance.theme,
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    container.innerHTML = "";
    term.open(container);
    fitAddon.fit();

    term.parser.registerOscHandler(7, (data: string) => {
      const parsed = parseOsc7Uri(data);
      if (parsed && !managed.disposed) {
        this.onOsc7Cwd?.(uiPaneId, parsed.host, parsed.path);
      }
      return true;
    });

    term.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const text = line.translateToString(true);
        const links: Array<{
          range: { start: { x: number; y: number }; end: { x: number; y: number } };
          text: string;
          activate: (ev: MouseEvent, matchedText: string) => void;
        }> = [];
        LINK_TOKEN_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = LINK_TOKEN_RE.exec(text)) !== null) {
          if (m[1]) {
            const url = m[1].replace(/[.,;:!?]+$/, "");
            const startX = m.index + 1;
            const endX = startX + url.length - 1;
            links.push({
              range: { start: { x: startX, y: bufferLineNumber }, end: { x: endX, y: bufferLineNumber } },
              text: url,
              activate: (ev) => {
                if (ev.metaKey) this.onLinkActivate?.(uiPaneId, "url", url);
              },
            });
          } else if (m[3]) {
            const pathStr = m[3];
            const pathOffset = m[0].indexOf(pathStr);
            const startX = m.index + pathOffset + 1;
            const endX = startX + pathStr.length - 1;
            links.push({
              range: { start: { x: startX, y: bufferLineNumber }, end: { x: endX, y: bufferLineNumber } },
              text: pathStr,
              activate: (ev) => {
                if (ev.metaKey) this.onLinkActivate?.(uiPaneId, "path", pathStr);
              },
            });
          }
        }
        callback(links.length > 0 ? links : undefined);
      },
    });

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return true;
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const lower = ev.key.toLowerCase();
        if (lower === "c" && term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void invoke("clipboard_write_text", { text: sel }).catch(() =>
              navigator.clipboard.writeText(sel).catch(() => {})
            );
          }
          return false;
        }
        if (lower === "v") return false;
        if (
          [
            "f",
            "t",
            "d",
            "w",
            "k",
            "h",
            "i",
            "n",
            "\\",
            "[",
            "]",
            ",",
            "=",
            "+",
            "-",
            "0",
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "9",
          ].includes(lower)
        ) {
          return false;
        }
      }
      return true;
    });

    const managed: ManagedPane = {
      uiPaneId,
      kind,
      backendPaneId: 0,
      epoch: 0,
      streamGeneration: 0,
      term,
      fitAddon,
      searchAddon,
      webglAddon: null,
      rendererMode: "default",
      resizeObserver: null,
      decoder: new TextDecoder("utf-8"),
      receivedBytes: 0,
      parsedBytes: 0,
      ackCommittedBytes: 0,
      pendingAckOffset: 0,
      ackInFlight: false,
      ackFailures: 0,
      ackStopped: false,
      ackRetryTimer: null,
      statsTimer: null,
      disposed: false,
    };
    this.panes.set(uiPaneId, managed);

    const onFrame = new Channel<ArrayBuffer>();
    onFrame.onmessage = (rawBuffer: ArrayBuffer) => {
      if (managed.disposed || !(rawBuffer instanceof ArrayBuffer)) return;
      if (rawBuffer.byteLength < FRAME_HEADER_LEN) return;
      const view = new DataView(rawBuffer);
      const paneId = view.getUint32(0, true);
      const epoch = Number(view.getBigUint64(4, true));
      const streamGen = Number(view.getBigUint64(12, true));
      const byteOffsetEnd = Number(view.getBigUint64(28, true));

      if (
        managed.backendPaneId !== 0 &&
        (paneId !== managed.backendPaneId ||
          epoch !== managed.epoch ||
          streamGen !== managed.streamGeneration)
      ) {
        return;
      }

      const payload = new Uint8Array(rawBuffer, FRAME_HEADER_LEN);
      managed.receivedBytes += payload.byteLength;

      let writeTarget: Uint8Array | string = payload;
      if (
        this.logHighlight &&
        payload.byteLength > 4 &&
        managed.term.buffer.active.type === "normal"
      ) {
        const decoded = managed.decoder.decode(payload, { stream: true });
        if (
          decoded.includes("ERROR") ||
          decoded.includes("WARN") ||
          decoded.includes("FAILED") ||
          decoded.includes("FATAL") ||
          decoded.includes("PANIC") ||
          decoded.includes("CRITICAL")
        ) {
          writeTarget = highlightPlainLogText(decoded);
        }
      }

      managed.term.write(writeTarget, () => {
        if (managed.disposed) return;
        managed.parsedBytes += payload.byteLength;
        if (byteOffsetEnd > managed.pendingAckOffset) {
          managed.pendingAckOffset = byteOffsetEnd;
        }
        this.flushAck(managed);
        this.scheduleStatsEmit(managed, false);
      });
    };

    try {
      if (kind === "local") {
        const created = await invoke<CreatedPane>("create_local_pane", {
          rows: term.rows || 24,
          cols: term.cols || 80,
        });
        if (managed.disposed) {
          void invoke("close_local_pane", { paneId: created.pane_id });
          return;
        }
        managed.backendPaneId = created.pane_id;
        managed.epoch = created.epoch;
        managed.streamGeneration = created.stream_generation;
        this.wireInputAndResize(managed, container);
        await invoke("start_local_pane", {
          paneId: managed.backendPaneId,
          epoch: managed.epoch,
          streamGeneration: managed.streamGeneration,
          onFrame,
        });
      } else if (sshSpec) {
        // Consume one-shot secrets immediately so they never linger in React state
        const oneShotSecret = sshSpec.secret ?? null;
        const oneShotJumpSecret = sshSpec.jump_secret ?? null;
        delete sshSpec.secret;
        delete sshSpec.jump_secret;

        term.writeln(`\x1b[36mConnecting to ${sshSpec.displayLabel}...\x1b[0m`);
        const connected = await invoke<SshPaneConnected>("connect_ssh_pane", {
          profileId: sshSpec.profile_id,
          secret: oneShotSecret,
          jumpSecret: oneShotJumpSecret,
          rows: term.rows || 24,
          cols: term.cols || 80,
          onFrame,
        });
        if (managed.disposed) {
          void invoke("close_ssh_pane", { paneId: connected.pane_id });
          return;
        }
        managed.backendPaneId = connected.pane_id;
        managed.epoch = connected.epoch;
        managed.streamGeneration = connected.stream_generation;
        managed.sshInfo = {
          host: connected.host,
          port: connected.port,
          username: connected.username,
          sftpReady: connected.sftp_ready,
          sftpStatusNote: connected.sftp_status_note,
          initialRemoteDir: connected.initial_remote_dir,
        };
        this.wireInputAndResize(managed, container);
        this.flushAck(managed);
      }
      this.scheduleStatsEmit(managed, true);
    } catch (err) {
      const msg = String(err);
      managed.error = msg;
      term.writeln(`\r\n\x1b[31m[Connection Error] ${msg}\x1b[0m`);
      this.scheduleStatsEmit(managed, true);
    }
  }

  private writeEncodedInput(managed: ManagedPane, data: string): void {
    const writeCmd = managed.kind === "local" ? "write_local_input" : "write_ssh_input";
    const encoded = textEncoder.encode(data);
    // Chunk large pastes so input never exceeds backend MAX_INPUT_BYTES (64 KiB)
    void (async () => {
      for (let off = 0; off < encoded.length; off += INPUT_CHUNK_BYTES) {
        if (managed.disposed) return;
        const slice = Array.from(encoded.subarray(off, off + INPUT_CHUNK_BYTES));
        try {
          await invoke(writeCmd, {
            paneId: managed.backendPaneId,
            epoch: managed.epoch,
            streamGeneration: managed.streamGeneration,
            data: slice,
          });
        } catch (err) {
          managed.error = String(err);
          this.scheduleStatsEmit(managed, true);
          return;
        }
      }
    })();
  }

  private wireInputAndResize(managed: ManagedPane, container: HTMLElement): void {
    managed.term.onData((data: string) => {
      if (managed.disposed || managed.backendPaneId === 0) return;
      this.writeEncodedInput(managed, data);
      this.onUserInput?.(managed.uiPaneId, data);
    });

    let lastCopiedSelection = "";
    const copySelectionIfNeeded = () => {
      if (!this.copyOnSelect || managed.disposed) return;
      if (managed.term.hasSelection()) {
        const text = managed.term.getSelection();
        if (text && text !== lastCopiedSelection) {
          lastCopiedSelection = text;
          void invoke("clipboard_write_text", { text }).catch(() =>
            navigator.clipboard.writeText(text).catch(() => {})
          );
        }
      } else {
        lastCopiedSelection = "";
      }
    };

    container.addEventListener("mouseup", () => {
      // Wait a tick for xterm.js to finalize selection on mouseup (handles drag & double/triple-click)
      window.setTimeout(copySelectionIfNeeded, 15);
    });

    container.addEventListener(
      "contextmenu",
      (ev: MouseEvent) => {
        if (!this.rightClickPaste || managed.disposed) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.onRightClickPaste?.(managed.uiPaneId);
      },
      true
    );

    const ro = new ResizeObserver(() => {
      if (!managed.disposed && container.clientWidth > 0 && container.clientHeight > 0) {
        this.fitAndSync(managed);
      }
    });
    ro.observe(container);
    managed.resizeObserver = ro;
  }

  private flushAck(managed: ManagedPane): void {
    if (
      managed.disposed ||
      managed.ackStopped ||
      managed.backendPaneId === 0 ||
      managed.ackInFlight ||
      managed.pendingAckOffset <= managed.ackCommittedBytes
    ) {
      return;
    }
    const targetOffset = managed.pendingAckOffset;
    const ackCmd = managed.kind === "local" ? "ack_local_bytes" : "ack_ssh_bytes";
    managed.ackInFlight = true;
    void invoke<BackendFlowMetrics>(ackCmd, {
      paneId: managed.backendPaneId,
      epoch: managed.epoch,
      streamGeneration: managed.streamGeneration,
      consumedOffset: targetOffset,
    })
      .then((metrics) => {
        if (managed.disposed) return;
        managed.ackFailures = 0;
        managed.ackCommittedBytes = metrics.ack_committed_bytes;
        this.scheduleStatsEmit(managed, false);
        managed.ackInFlight = false;
        if (managed.pendingAckOffset > managed.ackCommittedBytes) {
          this.flushAck(managed);
        }
      })
      .catch((err) => {
        managed.ackInFlight = false;
        if (managed.disposed) return;
        const msg = String(err);
        managed.ackFailures += 1;
        // Stop immediately on terminal/stale pane errors or after MAX_ACK_RETRIES
        if (
          msg.includes("not found") ||
          msg.includes("STALE_") ||
          managed.ackFailures >= MAX_ACK_RETRIES
        ) {
          managed.ackStopped = true;
          return;
        }
        // Linear backoff instead of immediate tight-loop recursion
        if (managed.ackRetryTimer === null) {
          const delayMs = 200 * managed.ackFailures;
          managed.ackRetryTimer = window.setTimeout(() => {
            managed.ackRetryTimer = null;
            if (!managed.disposed && !managed.ackStopped) {
              this.flushAck(managed);
            }
          }, delayMs);
        }
      });
  }

  fitPane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (pane && !pane.disposed) this.fitAndSync(pane);
  }

  focusPane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (pane && !pane.disposed) pane.term.focus();
  }

  toggleWebgl(uiPaneId: string, enable: boolean): RendererMode {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed) return "default";
    if (!enable) {
      pane.webglAddon?.dispose();
      pane.webglAddon = null;
      pane.rendererMode = "default";
      this.scheduleStatsEmit(pane, true);
      return pane.rendererMode;
    }
    if (pane.webglAddon) return pane.rendererMode;
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        pane.webglAddon = null;
        pane.rendererMode = "fallback-default";
        this.scheduleStatsEmit(pane, true);
      });
      pane.term.loadAddon(addon);
      pane.webglAddon = addon;
      pane.rendererMode = "webgl";
    } catch {
      pane.webglAddon = null;
      pane.rendererMode = "fallback-default";
    }
    this.scheduleStatsEmit(pane, true);
    return pane.rendererMode;
  }

  disposePane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane) return;
    pane.disposed = true;
    pane.ackStopped = true;
    this.panes.delete(uiPaneId);
    if (pane.statsTimer !== null) {
      window.clearTimeout(pane.statsTimer);
      pane.statsTimer = null;
    }
    if (pane.ackRetryTimer !== null) {
      window.clearTimeout(pane.ackRetryTimer);
      pane.ackRetryTimer = null;
    }
    pane.resizeObserver?.disconnect();
    pane.webglAddon?.dispose();
    pane.term.dispose();
    if (pane.backendPaneId > 0) {
      const closeCmd = pane.kind === "local" ? "close_local_pane" : "close_ssh_pane";
      void invoke(closeCmd, { paneId: pane.backendPaneId });
    }
  }

  disposeAll(): void {
    for (const id of Array.from(this.panes.keys())) {
      this.disposePane(id);
    }
  }

  private fitAndSync(pane: ManagedPane): void {
    try {
      pane.fitAddon.fit();
      if (pane.backendPaneId > 0 && pane.term.rows > 0 && pane.term.cols > 0) {
        const resizeCmd = pane.kind === "local" ? "resize_local_pane" : "resize_ssh_pane";
        void invoke(resizeCmd, {
          paneId: pane.backendPaneId,
          epoch: pane.epoch,
          streamGeneration: pane.streamGeneration,
          rows: pane.term.rows,
          cols: pane.term.cols,
        });
      }
    } catch {
      // Ignore while hidden
    }
  }

  private scheduleStatsEmit(pane: ManagedPane, immediate: boolean): void {
    if (!this.onStatsChange || pane.disposed) return;
    if (immediate) {
      if (pane.statsTimer !== null) {
        window.clearTimeout(pane.statsTimer);
        pane.statsTimer = null;
      }
      this.emitStatsNow(pane);
      return;
    }
    if (pane.statsTimer === null) {
      pane.statsTimer = window.setTimeout(() => {
        pane.statsTimer = null;
        if (!pane.disposed) this.emitStatsNow(pane);
      }, STATS_THROTTLE_MS);
    }
  }

  private emitStatsNow(pane: ManagedPane): void {
    this.onStatsChange?.(pane.uiPaneId, {
      kind: pane.kind,
      backendPaneId: pane.backendPaneId,
      epoch: pane.epoch,
      rendererMode: pane.rendererMode,
      receivedBytes: pane.receivedBytes,
      parsedBytes: pane.parsedBytes,
      ackCommittedBytes: pane.ackCommittedBytes,
      sshInfo: pane.sshInfo,
      error: pane.error,
    });
  }
}
