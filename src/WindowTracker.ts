import Meta from "gi://Meta";
import { Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";

type WindowCallback = (window: MetaWindow) => void;

type WindowSignals = {
  unmanaged: number;
  workspaceChanged: number;
  firstFrame?: { actor: MetaWindowActor; id: number };
};

export class WindowTracker {
  private readonly log = new Logger("WindowTracker");
  private readonly tracked = new Set<MetaWindow>();
  private readonly displaySignalIds: number[] = [];
  private readonly windowSignals = new Map<MetaWindow, WindowSignals>();
  private readonly addedListeners = new Set<WindowCallback>();
  private readonly removedListeners = new Set<WindowCallback>();
  private readonly movedListeners = new Set<WindowCallback>();

  start(initialWindows: MetaWindow[]): void {
    if (this.displaySignalIds.length === 0) {
      const createdId = global.display.connect(
        "window-created",
        (_display: unknown, window: unknown) => {
          this.trackWindow(window as MetaWindow, "deferred");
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
  }

  onAdded(callback: WindowCallback): () => void {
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

    const signals: WindowSignals = {
      unmanaged: unmanagedId,
      workspaceChanged: workspaceChangedId,
    };
    this.windowSignals.set(window, signals);

    if (addedTiming === "immediate") {
      this.emitAdded(window);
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
      this.emitAdded(window);
      return;
    }

    const firstFrameId = actor.connect("first-frame", () => {
      const stored = this.windowSignals.get(window);
      if (stored?.firstFrame) {
        this.safeDisconnectActor(stored.firstFrame.actor, stored.firstFrame.id);
        stored.firstFrame = undefined;
      }
      if (this.tracked.has(window)) {
        this.emitAdded(window);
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
    if (signals.firstFrame) {
      this.safeDisconnectActor(signals.firstFrame.actor, signals.firstFrame.id);
    }
  }

  private emitAdded(window: MetaWindow): void {
    for (const listener of this.addedListeners) {
      listener(window);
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
