import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";

const FRAME_HEADER_LEN = 28;

export type RendererMode = "default" | "webgl" | "fallback-default";

interface CreatedPane {
  pane_id: number;
  epoch: number;
  stream_generation: number;
}

export interface PaneStats {
  backendPaneId: number;
  rendererMode: RendererMode;
  receivedBytes: number;
  ackedBytes: number;
}

interface ManagedPane {
  uiPaneId: string;
  backendPaneId: number;
  epoch: number;
  streamGeneration: number;
  term: Terminal;
  fitAddon: FitAddon;
  webglAddon: WebglAddon | null;
  rendererMode: RendererMode;
  resizeObserver: ResizeObserver | null;
  receivedBytes: number;
  ackedBytes: number;
  pendingAckOffset: number;
  ackScheduled: boolean;
  disposed: boolean;
}

const textEncoder = new TextEncoder();

/**
 * Non-reactive TerminalController:
 * - Owns all xterm.js instances outside React state.
 * - Consumes Raw Binary Channel frames (ArrayBuffer) with zero JSON/Base64 overhead.
 * - Sends cumulative byte-offset ACKs from xterm.write parser callback.
 */
export class TerminalController {
  private panes = new Map<string, ManagedPane>();
  private optionAsMeta = false;
  private onStatsChange?: (uiPaneId: string, stats: PaneStats) => void;

  constructor(onStatsChange?: (uiPaneId: string, stats: PaneStats) => void) {
    this.onStatsChange = onStatsChange;
  }

  setOptionAsMeta(enabled: boolean): void {
    this.optionAsMeta = enabled;
    for (const pane of this.panes.values()) {
      pane.term.options.macOptionIsMeta = enabled;
    }
  }

  async attachPane(uiPaneId: string, container: HTMLElement): Promise<void> {
    const existing = this.panes.get(uiPaneId);
    if (existing) {
      if (existing.term.element && existing.term.element.parentElement !== container) {
        container.innerHTML = "";
        container.appendChild(existing.term.element);
      }
      this.fitAndSync(existing);
      return;
    }

    const term = new Terminal({
      fontFamily: '"SF Mono", "JetBrains Mono", Menlo, "PingFang SC", monospace',
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 10000,
      cursorBlink: true,
      macOptionIsMeta: this.optionAsMeta,
      allowProposedApi: false,
      theme: {
        background: "#16181d",
        foreground: "#e6edf3",
        cursor: "#58a6ff",
        selectionBackground: "rgba(88, 166, 255, 0.35)",
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    container.innerHTML = "";
    term.open(container);
    fitAddon.fit();

    // Ensure Cmd+C/V/T/D/W are handled by macOS/app, while Ctrl+C goes straight to PTY
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) {
        // Never intercept active IME composition events (UI02)
        return true;
      }
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const lower = ev.key.toLowerCase();
        if (lower === "c" && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection());
          return false;
        }
        if (lower === "v") {
          return false; // Let native paste / browser paste event feed xterm
        }
        if (["t", "d", "w", "k", "1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(lower)) {
          return false; // Let app/native menu handle window & tab shortcuts
        }
      }
      return true;
    });

    const managed: ManagedPane = {
      uiPaneId,
      backendPaneId: 0,
      epoch: 1,
      streamGeneration: 1,
      term,
      fitAddon,
      webglAddon: null,
      rendererMode: "default",
      resizeObserver: null,
      receivedBytes: 0,
      ackedBytes: 0,
      pendingAckOffset: 0,
      ackScheduled: false,
      disposed: false,
    };
    this.panes.set(uiPaneId, managed);

    const onFrame = new Channel<ArrayBuffer>();
    onFrame.onmessage = (rawBuffer: ArrayBuffer) => {
      if (managed.disposed || !(rawBuffer instanceof ArrayBuffer)) {
        return;
      }
      if (rawBuffer.byteLength < FRAME_HEADER_LEN) {
        return;
      }
      const view = new DataView(rawBuffer);
      const epoch = Number(view.getBigUint64(4, true));
      const streamGen = Number(view.getBigUint64(12, true));
      const byteOffsetEnd = Number(view.getBigUint64(20, true));

      if (epoch !== managed.epoch || streamGen !== managed.streamGeneration) {
        return;
      }

      const payload = new Uint8Array(rawBuffer, FRAME_HEADER_LEN);
      managed.receivedBytes = byteOffsetEnd;

      managed.term.write(payload, () => {
        if (managed.disposed) {
          return;
        }
        if (byteOffsetEnd > managed.pendingAckOffset) {
          managed.pendingAckOffset = byteOffsetEnd;
        }
        if (!managed.ackScheduled) {
          managed.ackScheduled = true;
          queueMicrotask(() => {
            managed.ackScheduled = false;
            if (managed.disposed || managed.pendingAckOffset <= managed.ackedBytes) {
              return;
            }
            const ackOffset = managed.pendingAckOffset;
            managed.ackedBytes = ackOffset;
            void invoke("ack_pane_bytes", {
              paneId: managed.backendPaneId,
              epoch: managed.epoch,
              streamGeneration: managed.streamGeneration,
              consumedOffset: ackOffset,
            });
            this.emitStats(managed);
          });
        }
      });
    };

    const created = await invoke<CreatedPane>("create_pane", {
      rows: term.rows || 24,
      cols: term.cols || 80,
      onFrame,
    });

    if (managed.disposed) {
      void invoke("close_pane", { paneId: created.pane_id });
      return;
    }

    managed.backendPaneId = created.pane_id;
    managed.epoch = created.epoch;
    managed.streamGeneration = created.stream_generation;
    this.emitStats(managed);

    term.onData((data: string) => {
      if (managed.disposed || managed.backendPaneId === 0) {
        return;
      }
      const bytes = Array.from(textEncoder.encode(data));
      void invoke("write_pane_input", {
        paneId: managed.backendPaneId,
        data: bytes,
      });
    });

    const ro = new ResizeObserver(() => {
      if (!managed.disposed && container.clientWidth > 0 && container.clientHeight > 0) {
        this.fitAndSync(managed);
      }
    });
    ro.observe(container);
    managed.resizeObserver = ro;
  }

  fitPane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (pane && !pane.disposed) {
      this.fitAndSync(pane);
    }
  }

  focusPane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (pane && !pane.disposed) {
      pane.term.focus();
    }
  }

  toggleWebgl(uiPaneId: string, enable: boolean): RendererMode {
    const pane = this.panes.get(uiPaneId);
    if (!pane || pane.disposed) {
      return "default";
    }
    if (!enable) {
      if (pane.webglAddon) {
        pane.webglAddon.dispose();
        pane.webglAddon = null;
      }
      pane.rendererMode = "default";
      this.emitStats(pane);
      return pane.rendererMode;
    }

    if (pane.webglAddon) {
      return pane.rendererMode;
    }

    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        pane.webglAddon = null;
        pane.rendererMode = "fallback-default";
        this.emitStats(pane);
      });
      pane.term.loadAddon(addon);
      pane.webglAddon = addon;
      pane.rendererMode = "webgl";
    } catch {
      pane.webglAddon = null;
      pane.rendererMode = "fallback-default";
    }
    this.emitStats(pane);
    return pane.rendererMode;
  }

  disposePane(uiPaneId: string): void {
    const pane = this.panes.get(uiPaneId);
    if (!pane) {
      return;
    }
    pane.disposed = true;
    this.panes.delete(uiPaneId);
    pane.resizeObserver?.disconnect();
    pane.webglAddon?.dispose();
    pane.term.dispose();
    if (pane.backendPaneId > 0) {
      void invoke("close_pane", { paneId: pane.backendPaneId });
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
        void invoke("resize_pane", {
          paneId: pane.backendPaneId,
          rows: pane.term.rows,
          cols: pane.term.cols,
        });
      }
    } catch {
      // Ignore fit calls while hidden
    }
  }

  private emitStats(pane: ManagedPane): void {
    this.onStatsChange?.(pane.uiPaneId, {
      backendPaneId: pane.backendPaneId,
      rendererMode: pane.rendererMode,
      receivedBytes: pane.receivedBytes,
      ackedBytes: pane.ackedBytes,
    });
  }
}
