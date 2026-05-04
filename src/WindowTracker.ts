import Meta from "gi://Meta";
import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";
import { WindowFilter } from "./WindowFilter.js";

export type WindowAddedContext = { focusAtCreation: MetaWindow | null };
type WindowAddedCallback = (window: MetaWindow, ctx: WindowAddedContext) => void;
type WindowCallback = (window: MetaWindow) => void;

type WindowSignals = {
  unmanaged: number;
  workspaceChanged: number;
  monitorChanged: number;
  positionChanged: number;
  firstFrame?: { actor: MetaWindowActor; id: number };
};

export class WindowTracker {
  private readonly log = new Logger("WindowTracker");
  private readonly filter: WindowFilter | undefined;
  private readonly floating: FloatingState | undefined;
  private readonly tracked = new Set<MetaWindow>();

  constructor(filter?: WindowFilter, floating?: FloatingState) {
    this.filter = filter;
    this.floating = floating;
  }
  private readonly displaySignalIds: number[] = [];
  private readonly windowSignals = new Map<MetaWindow, WindowSignals>();
  private readonly addedListeners = new Set<WindowAddedCallback>();
  private readonly removedListeners = new Set<WindowCallback>();
  private readonly movedListeners = new Set<WindowCallback>();

  // Focus at window-created time, keyed by window, until first-frame fires.
  private readonly pendingFocusAtCreation = new Map<MetaWindow, MetaWindow | null>();
  // Last-known monitor index per window, used to debounce position-changed
  // and detect inter-monitor moves regardless of which signal fires first.
  private readonly lastKnownMonitor = new Map<MetaWindow, number>();
  private lastFocused: MetaWindow | null = null;

  start(initialWindows: MetaWindow[]): void {
    if (this.displaySignalIds.length === 0) {
      const focusId = global.display.connect(
        "notify::focus-window",
        () => {
          const focused = global.display.focus_window as MetaWindow | null | undefined ?? null;
          if (focused && this.tracked.has(focused)) {
            this.lastFocused = focused;
          }
        },
      );
      this.displaySignalIds.push(focusId);

      const createdId = global.display.connect(
        "window-created",
        (_display: unknown, window: unknown) => {
          const win = window as MetaWindow;
          // Snapshot focus before the new window might steal it.
          const focusedNow = global.display.focus_window as MetaWindow | null;
          const focusAtCreation =
            focusedNow && this.tracked.has(focusedNow) ? focusedNow : this.lastFocused;
          this.pendingFocusAtCreation.set(win, focusAtCreation ?? null);
          this.trackWindow(win, "deferred");
        },
      );
      this.displaySignalIds.push(createdId);
    }

    for (const window of initialWindows) {
      this.trackWindow(window, "immediate");
    }
  }

  stop(): void {
    while (this.displaySignalIds.length > 0) {
      const id = this.displaySignalIds.pop();
      if (id !== undefined) {
        global.display.disconnect(id);
      }
    }

    for (const [window, signals] of this.windowSignals) {
      this.disconnectAllSignals(window, signals);
    }

    this.windowSignals.clear();
    this.tracked.clear();
    this.addedListeners.clear();
    this.removedListeners.clear();
    this.movedListeners.clear();
    this.pendingFocusAtCreation.clear();
    this.lastKnownMonitor.clear();
    this.lastFocused = null;
  }

  onAdded(callback: WindowAddedCallback): () => void {
    this.addedListeners.add(callback);
    return () => {
      this.addedListeners.delete(callback);
    };
  }

  onRemoved(callback: WindowCallback): () => void {
    this.removedListeners.add(callback);
    return () => {
      this.removedListeners.delete(callback);
    };
  }

  onMoved(callback: WindowCallback): () => void {
    this.movedListeners.add(callback);
    return () => {
      this.movedListeners.delete(callback);
    };
  }

  getFocused(): MetaWindow | null {
    return this.lastFocused;
  }

  release(window: MetaWindow): void {
    this.untrackWindow(window, true);
  }

  isManaged(window: MetaWindow): boolean {
    return this.tracked.has(window);
  }

  getManagedWindows(): MetaWindow[] {
    return Array.from(this.tracked);
  }

  private trackWindow(
    window: MetaWindow,
    addedTiming: "immediate" | "deferred",
  ): void {
    if (!this.isTileable(window) || this.tracked.has(window)) {
      this.log.debug("skipped (not tileable or already tracked): %s", window.get_title?.() ?? "unknown");
      this.pendingFocusAtCreation.delete(window);
      return;
    }

    // For newly-created windows, prevent the maximize state from ever
    // painting — unmaximize before first-frame fires.
    if (addedTiming === "deferred" && this.isWindowMaximized(window)) {
      window.unmaximize?.(Meta.MaximizeFlags.BOTH);
    }

    this.tracked.add(window);
    this.log.debug("tracking: %s (%s)", window.get_title?.() ?? "unknown", addedTiming);

    const unmanagedId = window.connect("unmanaged", () => {
      this.untrackWindow(window, true);
    });

    const workspaceChangedId = window.connect("workspace-changed", () => {
      if (this.tracked.has(window)) {
        this.emitMoved(window);
      }
    });

    const monitorChangedId = window.connect("notify::monitor", () => {
      this.maybeEmitMonitorMove(window);
    });

    const positionChangedId = window.connect("position-changed", () => {
      this.maybeEmitMonitorMove(window);
    });

    this.lastKnownMonitor.set(window, this.readMonitor(window));

    const signals: WindowSignals = {
      unmanaged: unmanagedId,
      workspaceChanged: workspaceChangedId,
      monitorChanged: monitorChangedId,
      positionChanged: positionChangedId,
    };
    this.windowSignals.set(window, signals);

    if (addedTiming === "immediate") {
      this.emitAdded(window, null);
      return;
    }

    this.deferAddedUntilFirstFrame(window, signals);
  }

  private deferAddedUntilFirstFrame(
    window: MetaWindow,
    signals: WindowSignals,
  ): void {
    const actor =
      typeof window.get_compositor_private === "function"
        ? window.get_compositor_private()
        : null;

    if (!actor) {
      const focusAtCreation = this.pendingFocusAtCreation.get(window) ?? null;
      this.pendingFocusAtCreation.delete(window);
      this.emitAdded(window, focusAtCreation);
      return;
    }

    const firstFrameId = actor.connect("first-frame", () => {
      const stored = this.windowSignals.get(window);
      if (stored?.firstFrame) {
        this.safeDisconnectActor(stored.firstFrame.actor, stored.firstFrame.id);
        stored.firstFrame = undefined;
      }
      if (this.tracked.has(window)) {
        const focusAtCreation = this.pendingFocusAtCreation.get(window) ?? null;
        this.pendingFocusAtCreation.delete(window);
        this.emitAdded(window, focusAtCreation);
      }
    });

    signals.firstFrame = { actor, id: firstFrameId };
  }

  private untrackWindow(window: MetaWindow, emitRemoved: boolean): void {
    if (!this.tracked.has(window)) {
      return;
    }

    this.log.debug("untracking: %s", window.get_title?.() ?? "unknown");
    this.tracked.delete(window);
    this.floating?.remove(window);
    this.lastKnownMonitor.delete(window);

    if (this.lastFocused === window) {
      this.lastFocused = null;
    }

    const signals = this.windowSignals.get(window);
    if (signals) {
      this.disconnectAllSignals(window, signals);
      this.windowSignals.delete(window);
    }

    if (emitRemoved) {
      this.emitRemoved(window);
    }
  }

  private disconnectAllSignals(
    window: MetaWindow,
    signals: WindowSignals,
  ): void {
    this.safeDisconnectWindow(window, signals.unmanaged);
    this.safeDisconnectWindow(window, signals.workspaceChanged);
    this.safeDisconnectWindow(window, signals.monitorChanged);
    this.safeDisconnectWindow(window, signals.positionChanged);
    if (signals.firstFrame) {
      this.safeDisconnectActor(signals.firstFrame.actor, signals.firstFrame.id);
    }
  }

  private maybeEmitMonitorMove(window: MetaWindow): void {
    if (!this.tracked.has(window)) return;
    const current = this.readMonitor(window);
    if (this.lastKnownMonitor.get(window) === current) return;
    this.lastKnownMonitor.set(window, current);
    this.emitMoved(window);
  }

  private readMonitor(window: MetaWindow): number {
    if (typeof window.get_monitor === "function") {
      const idx = window.get_monitor();
      return typeof idx === "number" && idx >= 0 ? idx : 0;
    }
    return 0;
  }

  private emitAdded(window: MetaWindow, focusAtCreation: MetaWindow | null): void {
    const ctx: WindowAddedContext = { focusAtCreation };
    for (const listener of this.addedListeners) {
      listener(window, ctx);
    }
  }

  private emitRemoved(window: MetaWindow): void {
    for (const listener of this.removedListeners) {
      listener(window);
    }
  }

  private emitMoved(window: MetaWindow): void {
    for (const listener of this.movedListeners) {
      listener(window);
    }
  }

  private isWindowMaximized(window: MetaWindow): boolean {
    return Boolean(window.maximized_horizontally || window.maximized_vertically);
  }

  private isTileable(window: MetaWindow): boolean {
    if (window.get_window_type() !== Meta.WindowType.NORMAL) {
      return false;
    }

    if (
      typeof window.is_skip_taskbar === "function" &&
      window.is_skip_taskbar()
    ) {
      return false;
    }

    if (
      typeof window.is_override_redirect === "function" &&
      window.is_override_redirect()
    ) {
      return false;
    }

    if (
      typeof window.get_transient_for === "function" &&
      window.get_transient_for() !== null
    ) {
      return false;
    }

    if (this.filter && !this.filter.shouldTile(window)) {
      return false;
    }

    return true;
  }

  private safeDisconnectWindow(window: MetaWindow, signalId: number): void {
    try {
      window.disconnect(signalId);
    } catch {
      // Ignore stale signal ids during shutdown.
    }
  }

  private safeDisconnectActor(actor: MetaWindowActor, signalId: number): void {
    try {
      actor.disconnect(signalId);
    } catch {
      // Ignore stale signal ids during shutdown.
    }
  }
}
