import Meta from "gi://Meta";
import type { MetaWindow } from "./types.js";

type WindowCallback = (window: MetaWindow) => void;

export class WindowTracker {
  private readonly tracked = new Set<MetaWindow>();
  private readonly displaySignalIds: number[] = [];
  private readonly unmanagedSignalIds = new Map<MetaWindow, number>();
  private readonly addedListeners = new Set<WindowCallback>();
  private readonly removedListeners = new Set<WindowCallback>();

  start(initialWindows: MetaWindow[]): void {
    if (this.displaySignalIds.length === 0) {
      const createdId = global.display.connect(
        "window-created",
        (_display: unknown, window: unknown) => {
          this.trackWindow(window as MetaWindow, true);
        },
      );
      this.displaySignalIds.push(createdId);
    }

    for (const window of initialWindows) {
      this.trackWindow(window, false);
    }
  }

  stop(): void {
    while (this.displaySignalIds.length > 0) {
      const id = this.displaySignalIds.pop();
      if (id !== undefined) {
        global.display.disconnect(id);
      }
    }

    for (const [window, signalId] of this.unmanagedSignalIds) {
      this.safeDisconnectWindow(window, signalId);
    }

    this.unmanagedSignalIds.clear();
    this.tracked.clear();
    this.addedListeners.clear();
    this.removedListeners.clear();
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

  isManaged(window: MetaWindow): boolean {
    return this.tracked.has(window);
  }

  getManagedWindows(): MetaWindow[] {
    return Array.from(this.tracked);
  }

  private trackWindow(window: MetaWindow, emitAdded: boolean): void {
    if (!this.isTileable(window) || this.tracked.has(window)) {
      return;
    }

    this.tracked.add(window);

    const unmanagedId = window.connect("unmanaged", () => {
      this.untrackWindow(window, true);
    });

    this.unmanagedSignalIds.set(window, unmanagedId);

    if (emitAdded) {
      this.emitAdded(window);
    }
  }

  private untrackWindow(window: MetaWindow, emitRemoved: boolean): void {
    if (!this.tracked.has(window)) {
      return;
    }

    this.tracked.delete(window);

    const signalId = this.unmanagedSignalIds.get(window);
    if (signalId !== undefined) {
      this.safeDisconnectWindow(window, signalId);
      this.unmanagedSignalIds.delete(window);
    }

    if (emitRemoved) {
      this.emitRemoved(window);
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

  private isTileable(window: MetaWindow): boolean {
    const isNormal = window.get_window_type() === Meta.WindowType.NORMAL;
    const skipTaskbar =
      typeof window.is_skip_taskbar === "function"
        ? window.is_skip_taskbar()
        : false;
    return isNormal && !skipTaskbar;
  }

  private safeDisconnectWindow(window: MetaWindow, signalId: number): void {
    try {
      window.disconnect(signalId);
    } catch {
      // Ignore stale signal ids during shutdown.
    }
  }
}
