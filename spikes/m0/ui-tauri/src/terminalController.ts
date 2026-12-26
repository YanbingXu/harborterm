import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";

const FRAME_HEADER_LEN = 36;
const STATS_THROTTLE_MS = 100;

export type RendererMode = "default" | "webgl" | "fallback-default";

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
  backendPaneId: number;
  rendererMode: RendererMode;
  receivedBytes: number;
  parsedBytes: number;
  ackCommittedBytes: number;
  sequenceGaps: number;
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
  lastSequence: number;
  receivedBytes: number;
  parsedBytes: number;
  ackCommittedBytes: number;
  sequenceGaps: number;
  pendingAckOffset: number;
  ackInFlight: boolean;
  statsTimer: number | null;
  disposed: boolean;
}

const textEncoder = new TextEncoder();

/**
 * Non-reactive TerminalController:
 * - Owns xterm.js instances outside React state.
 * - Uses two-phase create_pane -> start_pane so no frame can arrive before identity binding.
 * - Validates pane_id, epoch, stream_generation, sequence continuity, and payload offset.
 * - Separates receivedBytes / parsedBytes / ackCommittedBytes (updated only after Rust confirms ACK).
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

  getRendererMode(uiPaneId: string): RendererMode {
    return this.panes.get(uiPaneId)?.rendererMode ?? "default";
  }

  async attachPane(uiPaneId: string, container: HTMLElement): Promise<void> {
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

    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) {
        return true;
      }
      if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const lower = ev.key.toLowerCase();
        if (lower === "c" && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection());
          return false;
        }
        if (lower === "v") {
          return false;
        }
        if (["t", "d", "w", "1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(lower)) {
          return false;
        }
      }
      return true;
    });

    const managed: ManagedPane = {
      uiPaneId,
      backendPaneId: 0,
      epoch: 0,
      streamGeneration: 0,
      term,
      fitAddon,
      webglAddon: null,
      rendererMode: "default",
      resizeObserver: null,
      lastSequence: 0,
      receivedBytes: 0,
      parsedBytes: 0,
      ackCommittedBytes: 0,
      sequenceGaps: 0,
      pendingAckOffset: 0,
      ackInFlight: false,
      statsTimer: null,
      disposed: false,
    };
    this.panes.set(uiPaneId, managed);

    // Phase 1: create pane and bind identity BEFORE streaming starts
    let created: CreatedPane;
    try {
      created = await invoke<CreatedPane>("create_pane", {
        rows: term.rows || 24,
        cols: term.cols || 80,
      });
    } catch (err) {
      this.panes.delete(uiPaneId);
      term.dispose();
      throw err;
    }

    if (managed.disposed) {
      void invoke("close_pane", { paneId: created.pane_id });
      return;
    }

    managed.backendPaneId = created.pane_id;
    managed.epoch = created.epoch;
    managed.streamGeneration = created.stream_generation;
    this.scheduleStatsEmit(managed, true);

    term.onData((data: string) => {
      if (managed.disposed || managed.backendPaneId === 0) {
        return;
      }
      const bytes = Array.from(textEncoder.encode(data));
      void invoke("write_pane_input", {
        paneId: managed.backendPaneId,
        epoch: managed.epoch,
        streamGeneration: managed.streamGeneration,
        data: bytes,
      });
    });

    const onFrame = new Channel<ArrayBuffer>();
    onFrame.onmessage = (rawBuffer: ArrayBuffer) => {
      if (managed.disposed || !(rawBuffer instanceof ArrayBuffer)) {
        return;
      }
      if (rawBuffer.byteLength < FRAME_HEADER_LEN) {
        return;
      }
      const view = new DataView(rawBuffer);
      const paneId = view.getUint32(0, true);
      const epoch = Number(view.getBigUint64(4, true));
      const streamGen = Number(view.getBigUint64(12, true));
      const sequence = Number(view.getBigUint64(20, true));
      const byteOffsetEnd = Number(view.getBigUint64(28, true));

      if (
        paneId !== managed.backendPaneId ||
        epoch !== managed.epoch ||
        streamGen !== managed.streamGeneration
      ) {
        return;
      }

      const payload = new Uint8Array(rawBuffer, FRAME_HEADER_LEN);
      if (sequence !== managed.lastSequence + 1) {
        managed.sequenceGaps += 1;
      }
      managed.lastSequence = sequence;
      managed.receivedBytes += payload.byteLength;

      managed.term.write(payload, () => {
        if (managed.disposed) {
          return;
        }
        managed.parsedBytes += payload.byteLength;
        if (byteOffsetEnd > managed.pendingAckOffset) {
          managed.pendingAckOffset = byteOffsetEnd;
        }
        this.flushAck(managed);
        this.scheduleStatsEmit(managed, false);
      });
    };

    const ro = new ResizeObserver(() => {
      if (!managed.disposed && container.clientWidth > 0 && container.clientHeight > 0) {
        this.fitAndSync(managed);
      }
    });
    ro.observe(container);
    managed.resizeObserver = ro;

    // Phase 2: start streaming now that identity + handler + resize observer are ready
    await invoke("start_pane", {
      paneId: managed.backendPaneId,
      epoch: managed.epoch,
      streamGeneration: managed.streamGeneration,
      onFrame,
    });
  }

  private flushAck(managed: ManagedPane): void {
    if (
      managed.disposed ||
      managed.ackInFlight ||
      managed.pendingAckOffset <= managed.ackCommittedBytes
    ) {
      return;
    }
    const targetOffset = managed.pendingAckOffset;
    managed.ackInFlight = true;
    void invoke<BackendFlowMetrics>("ack_pane_bytes", {
      paneId: managed.backendPaneId,
      epoch: managed.epoch,
      streamGeneration: managed.streamGeneration,
      consumedOffset: targetOffset,
    })
      .then((metrics) => {
        if (managed.disposed) return;
        managed.ackCommittedBytes = metrics.ack_committed_bytes;
        this.scheduleStatsEmit(managed, false);
      })
      .catch(() => {
        // Leave ackCommittedBytes unchanged on failure so UI never fakes ACK
      })
      .finally(() => {
        managed.ackInFlight = false;
        if (!managed.disposed && managed.pendingAckOffset > managed.ackCommittedBytes) {
          this.flushAck(managed);
        }
      });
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
      this.scheduleStatsEmit(pane, true);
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
    if (!pane) {
      return;
    }
    pane.disposed = true;
    this.panes.delete(uiPaneId);
    if (pane.statsTimer !== null) {
      window.clearTimeout(pane.statsTimer);
      pane.statsTimer = null;
    }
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
          epoch: pane.epoch,
          streamGeneration: pane.streamGeneration,
          rows: pane.term.rows,
          cols: pane.term.cols,
        });
      }
    } catch {
      // Ignore fit calls while hidden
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
        if (!pane.disposed) {
          this.emitStatsNow(pane);
        }
      }, STATS_THROTTLE_MS);
    }
  }

  private emitStatsNow(pane: ManagedPane): void {
    this.onStatsChange?.(pane.uiPaneId, {
      backendPaneId: pane.backendPaneId,
      rendererMode: pane.rendererMode,
      receivedBytes: pane.receivedBytes,
      parsedBytes: pane.parsedBytes,
      ackCommittedBytes: pane.ackCommittedBytes,
      sequenceGaps: pane.sequenceGaps,
    });
  }
}
