// SPDX-License-Identifier: GPL-3.0-or-later

import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";
import type { Settings } from "./Settings.js";
import { shouldTile } from "./WindowFilter.js";

// Owns the managed window set and its signal connections. Reports window
// lifecycle, movement and focus events and remembers user-maximized windows.

export type WindowAddedContext = {
  focusAtCreation: MetaWindow | null;
  // How it reached the layout. "first-frame": just created, its frame still
  // the size the app asked for. "adopted": already open when management
  // started (at enable, or a blacklist rule stopped matching), so its frame
  // says nothing about the app's preference.
  timing: AddedTiming;
};
export type AddedTiming = "first-frame" | "adopted";
type WindowAddedCallback = (window: MetaWindow, ctx: WindowAddedContext) => void;
type WindowCallback = (window: MetaWindow) => void;
// `closed` tells a window that is going away from one released (a never-tile
// rule now matches it), which stays open.
type WindowRemovedCallback = (window: MetaWindow, closed: boolean) => void;

type WindowSignals = {
  unmanaged: number;
  workspaceChanged: number;
  monitorChanged: number;
  maximizedH: number;
  maximizedV: number;
  fullscreen: number;
  firstFrame?: { actor: MetaWindowActor; id: number };
};

export class WindowTracker {
  private readonly log = new Logger("WindowTracker");
  private readonly settings: Settings | undefined;
  private readonly tracked = new Set<MetaWindow>();
  // Windows that have completed their add (passed first-frame and entered the
  // layout). Only these become maximize-keep candidates, so apps that spawn
  // maximized are tiled normally, and only these count for focus.
  private readonly addedWindows = new Set<MetaWindow>();

  constructor(settings: Settings | undefined) {
    this.settings = settings;
  }
  private readonly displaySignalIds: number[] = [];
  private readonly windowSignals = new Map<MetaWindow, WindowSignals>();
  private readonly addedListeners = new Set<WindowAddedCallback>();
  private readonly removedListeners = new Set<WindowRemovedCallback>();
  private readonly movedListeners = new Set<WindowCallback>();
  private readonly focusChangedListeners = new Set<WindowCallback>();
  private readonly maximizeClearedListeners = new Set<WindowCallback>();
  private readonly maximizedListeners = new Set<WindowCallback>();
  private readonly fullscreenClearedListeners = new Set<WindowCallback>();
  private readonly untrackedFocusListeners = new Set<WindowCallback>();

  // Focus at window-created time, keyed by window, until first-frame fires.
  private readonly pendingFocusAtCreation = new Map<MetaWindow, MetaWindow | null>();
  // Last-known monitor index per window, to detect inter-monitor moves
  // whichever signal fires first.
  private readonly lastKnownMonitor = new Map<MetaWindow, number>();
  // Last-known maximized (H||V) state per window, for edge detection in
  // handleMaximizeNotify.
  private readonly maximizedState = new Map<MetaWindow, boolean>();
  private lastFocused: MetaWindow | null = null;
  // The position-changed fallback warning is logged once per enable.
  private warnedMonitorFallback = false;
  // Windows the user has maximized. Maximize is tied to window identity, not
  // workspace: a window in this set stays maximized (and is excluded from
  // relayout by the Coordinator) until focus moves to a different window on
  // its own workspace and monitor, it is moved, or it is manually
  // un-maximized. Any number can be kept at once.
  private readonly maximizedWindows = new Set<MetaWindow>();

  start(initialWindows: MetaWindow[]): void {
    if (this.displaySignalIds.length === 0) {
      const focusId = global.display.connect("notify::focus-window", () => {
        const focused = (global.display.focus_window as MetaWindow | null | undefined) ?? null;
        // Gated on added, not tracked: a window that has not reached
        // first-frame is not in the layout, so it must not move lastFocused,
        // or a dialog focused in that gap would un-maximize its own parent.
        // emitAdded catches up for the windows that do make it. See
        // docs/mutter.md, "First frame and spawn".
        if (focused && this.addedWindows.has(focused)) {
          this.lastFocused = focused;
          this.emitFocusChanged(focused);
        } else if (focused) {
          this.emitUntrackedFocus(focused);
        }
      });
      this.displaySignalIds.push(focusId);

      const createdId = global.display.connect("window-created", (_display: unknown, window: unknown) => {
        const win = window as MetaWindow;
        // Snapshot focus before the new window might steal it.
        const focusedNow = global.display.focus_window as MetaWindow | null;
        const focusAtCreation = focusedNow && this.tracked.has(focusedNow) ? focusedNow : this.lastFocused;
        this.pendingFocusAtCreation.set(win, focusAtCreation ?? null);
        this.trackWindow(win, "deferred");
      });
      this.displaySignalIds.push(createdId);
    }

    for (const window of initialWindows) {
      this.trackWindow(window, "immediate");
    }
  }

  destroy(): void {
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
    this.addedWindows.clear();
    this.maximizedState.clear();
    this.addedListeners.clear();
    this.removedListeners.clear();
    this.movedListeners.clear();
    this.focusChangedListeners.clear();
    this.maximizeClearedListeners.clear();
    this.maximizedListeners.clear();
    this.fullscreenClearedListeners.clear();
    this.untrackedFocusListeners.clear();
    this.pendingFocusAtCreation.clear();
    this.lastKnownMonitor.clear();
    this.lastFocused = null;
    this.maximizedWindows.clear();
  }

  onAdded(callback: WindowAddedCallback): () => void {
    this.addedListeners.add(callback);
    return () => {
      this.addedListeners.delete(callback);
    };
  }

  onRemoved(callback: WindowRemovedCallback): () => void {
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

  // Fires when focus moves to an *added* window (past first-frame, so in the
  // layout or floating under our management), and once more at add time for a
  // window that already held focus. Dialogs and popups never reach it. Drives
  // the maximize-on-focus-change policy.
  onFocusChanged(callback: WindowCallback): () => void {
    this.focusChangedListeners.add(callback);
    return () => {
      this.focusChangedListeners.delete(callback);
    };
  }

  // Fires when the tracked maximized window transitions to un-maximized on its
  // own (e.g. Super+Down / titlebar), so the Coordinator can re-tile it.
  onMaximizeCleared(callback: WindowCallback): () => void {
    this.maximizeClearedListeners.add(callback);
    return () => {
      this.maximizeClearedListeners.delete(callback);
    };
  }

  // Fires when an added window becomes maximized or fullscreen, by the user
  // or by its app (focus mode promotes a thumbnail that does).
  onMaximized(callback: WindowCallback): () => void {
    this.maximizedListeners.add(callback);
    return () => {
      this.maximizedListeners.delete(callback);
    };
  }

  // Fires when an added window leaves full screen, for the Coordinator to
  // re-place it: Mutter restores the frame it had before, which for a
  // focus-mode thumbnail that went full screen is its retained frame.
  onFullscreenCleared(callback: WindowCallback): () => void {
    this.fullscreenClearedListeners.add(callback);
    return () => {
      this.fullscreenClearedListeners.delete(callback);
    };
  }

  // Fires when focus moves to a window that is not in the layout: a dialog,
  // a transient, or a window not yet at its first frame. lastFocused is left
  // alone (see the focus handler); focus mode uses it to promote the parent
  // of a dialog whose parent is a thumbnail.
  onUntrackedFocus(callback: WindowCallback): () => void {
    this.untrackedFocusListeners.add(callback);
    return () => {
      this.untrackedFocusListeners.delete(callback);
    };
  }

  getFocused(): MetaWindow | null {
    return this.lastFocused;
  }

  // The window with keyboard focus right now, if we manage it. Unlike the
  // sticky getFocused(), a keybinding on an unmanaged window (a dialog, a
  // blacklisted app) must do nothing, not act on the last tiled one.
  getFocusedManaged(): MetaWindow | null {
    const focused = (global.display.focus_window as MetaWindow | null | undefined) ?? null;
    return focused && this.tracked.has(focused) ? focused : null;
  }

  // The window a new one will be placed beside, until its first frame.
  focusAtCreationOf(window: MetaWindow): MetaWindow | null {
    return this.pendingFocusAtCreation.get(window) ?? null;
  }

  isKeptMaximized(window: MetaWindow): boolean {
    return this.maximizedWindows.has(window);
  }

  clearMaximized(window: MetaWindow): void {
    this.maximizedWindows.delete(window);
  }

  getKeptMaximized(): ReadonlySet<MetaWindow> {
    return this.maximizedWindows;
  }

  // Keeps `windows` maximized again after the extension was turned off and
  // on in one go, those still added and maximized: an adopted window shows
  // no rising edge, and would be tiled.
  restoreKeptMaximized(windows: readonly MetaWindow[]): void {
    for (const window of windows) {
      if (this.addedWindows.has(window) && this.isWindowMaximized(window)) this.maximizedWindows.add(window);
    }
  }

  release(window: MetaWindow): void {
    this.untrackWindow(window, "released");
  }

  // Starts managing a window that is already open, as enable() does for the
  // ones it finds. A window that is not tileable or is already managed is left
  // alone. `focusAtCreation` is the window to place it beside.
  adopt(window: MetaWindow, focusAtCreation: MetaWindow | null): void {
    this.trackWindow(window, "immediate", focusAtCreation);
  }

  // Past first-frame (or adopted): the window has been announced to listeners
  // and is expected to have a place in the layout.
  isAdded(window: MetaWindow): boolean {
    return this.addedWindows.has(window);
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
    focusAtCreation: MetaWindow | null = null,
  ): void {
    if (!this.isTileable(window) || this.tracked.has(window)) {
      this.log.debug("skipped (not tileable or already tracked): %s", window.get_title() ?? "unknown");
      this.pendingFocusAtCreation.delete(window);
      return;
    }

    this.tracked.add(window);
    this.log.debug("tracking: %s (%s)", window.get_title() ?? "unknown", addedTiming);

    const unmanagedId = window.connect("unmanaged", () => {
      this.untrackWindow(window, "closed");
    });

    const workspaceChangedId = window.connect("workspace-changed", () => {
      if (this.tracked.has(window)) {
        this.log.debug(
          "moved: %s workspace changed (added=%s)",
          window.get_title() ?? "unknown",
          this.addedWindows.has(window),
        );
        this.emitMoved(window);
      }
    });

    // notify::main-monitor fires once the value is current, unlike
    // position-changed, which reads the monitor one step late and made windows
    // flip-flop between monitors. See docs/mutter.md, "Window signals".
    // position-changed stays only as a fallback for a Mutter without the
    // property, which `in` detects.
    const hasMainMonitor = "main_monitor" in window;
    const monitorSignal = hasMainMonitor ? "notify::main-monitor" : "position-changed";
    if (!hasMainMonitor && !this.warnedMonitorFallback) {
      // Said once, so a relayout storm on such a Mutter has an explanation in
      // the journal.
      this.warnedMonitorFallback = true;
      this.log.warn(
        "this Mutter has no main-monitor property; tracking monitor changes " +
          "through position-changed, which reports them late and can make " +
          "windows bounce between monitors",
      );
    }
    const monitorChangedId = window.connect(monitorSignal, () => {
      this.maybeEmitMonitorMove(window, monitorSignal);
    });

    // User-driven maximize is tracked so the Coordinator can keep the window
    // maximized across relayouts. One that spawns maximized never joins
    // maximizedWindows: a rising edge counts only once it is in addedWindows.
    const onMaximizeNotify = (): void => this.handleMaximizeNotify(window);
    const maximizedHId = window.connect("notify::maximized-horizontally", onMaximizeNotify);
    const maximizedVId = window.connect("notify::maximized-vertically", onMaximizeNotify);
    const fullscreenId = window.connect("notify::fullscreen", () => {
      if (!this.addedWindows.has(window)) return;
      if (window.is_fullscreen()) this.emitMaximized(window);
      else this.emitFullscreenCleared(window);
    });

    this.lastKnownMonitor.set(window, this.readMonitor(window));
    this.maximizedState.set(window, this.isWindowMaximized(window));

    const signals: WindowSignals = {
      unmanaged: unmanagedId,
      workspaceChanged: workspaceChangedId,
      monitorChanged: monitorChangedId,
      maximizedH: maximizedHId,
      maximizedV: maximizedVId,
      fullscreen: fullscreenId,
    };
    this.windowSignals.set(window, signals);

    if (addedTiming === "immediate") {
      this.emitAdded(window, focusAtCreation, "adopted");
      return;
    }

    this.deferAddedUntilFirstFrame(window, signals);
  }

  private deferAddedUntilFirstFrame(window: MetaWindow, signals: WindowSignals): void {
    const actor = window.get_compositor_private() as MetaWindowActor | null;

    if (!actor) {
      this.emitAddedIfStillTileable(window);
      return;
    }

    const firstFrameId = actor.connect("first-frame", () => {
      const stored = this.windowSignals.get(window);
      if (stored?.firstFrame) {
        this.safeDisconnectActor(stored.firstFrame.actor, stored.firstFrame.id);
        stored.firstFrame = undefined;
      }
      if (this.tracked.has(window)) {
        this.emitAddedIfStillTileable(window);
      }
    });

    signals.firstFrame = { actor, id: firstFrameId };
  }

  // `removed` is what listeners hear of it, or null for a window never
  // announced to them.
  private untrackWindow(window: MetaWindow, removed: "closed" | "released" | null): void {
    if (!this.tracked.has(window)) {
      return;
    }

    this.log.debug("untracking: %s", window.get_title() ?? "unknown");
    this.tracked.delete(window);
    this.addedWindows.delete(window);
    this.maximizedState.delete(window);
    this.lastKnownMonitor.delete(window);
    // A window untracked before first-frame (a rejected dialog, one destroyed
    // mid-creation) would otherwise leak its focus snapshot.
    this.pendingFocusAtCreation.delete(window);

    if (this.lastFocused === window) {
      this.lastFocused = null;
    }

    this.maximizedWindows.delete(window);

    const signals = this.windowSignals.get(window);
    if (signals) {
      this.disconnectAllSignals(window, signals);
      this.windowSignals.delete(window);
    }

    if (removed) {
      this.emitRemoved(window, removed === "closed");
    }
  }

  private disconnectAllSignals(window: MetaWindow, signals: WindowSignals): void {
    this.safeDisconnectWindow(window, signals.unmanaged);
    this.safeDisconnectWindow(window, signals.workspaceChanged);
    this.safeDisconnectWindow(window, signals.monitorChanged);
    this.safeDisconnectWindow(window, signals.maximizedH);
    this.safeDisconnectWindow(window, signals.maximizedV);
    this.safeDisconnectWindow(window, signals.fullscreen);
    if (signals.firstFrame) {
      this.safeDisconnectActor(signals.firstFrame.actor, signals.firstFrame.id);
    }
  }

  private maybeEmitMonitorMove(window: MetaWindow, source: string): void {
    if (!this.tracked.has(window)) return;
    const current = this.readMonitor(window);
    const previous = this.lastKnownMonitor.get(window);
    if (previous === current) return;
    this.lastKnownMonitor.set(window, current);
    // The frame says why the monitor changed: one straddling a monitor edge
    // (a client refusing a tile narrower than its minimum) reads differently
    // from one wholly on the new monitor.
    const r = window.get_frame_rect();
    this.log.debug(
      "moved: %s monitor %s -> %d via %s, frame %s (added=%s)",
      window.get_title() ?? "unknown",
      String(previous),
      current,
      source,
      `${r.width}x${r.height}+${r.x}+${r.y}`,
      this.addedWindows.has(window),
    );
    this.emitMoved(window);
  }

  private readMonitor(window: MetaWindow): number {
    const idx = window.get_monitor();
    return idx >= 0 ? idx : 0;
  }

  // Tileability is checked again at first-frame: a window tileable at
  // window-created may have become a transient dialog by now. It was never
  // tiled, so it is untracked without emitting removed.
  private emitAddedIfStillTileable(window: MetaWindow): void {
    if (!this.isTileable(window)) {
      this.log.debug("no longer tileable at first-frame, dropping: %s", window.get_title() ?? "unknown");
      this.untrackWindow(window, null);
      return;
    }
    const focusAtCreation = this.pendingFocusAtCreation.get(window) ?? null;
    this.pendingFocusAtCreation.delete(window);
    this.emitAdded(window, focusAtCreation, "first-frame");
  }

  private emitAdded(window: MetaWindow, focusAtCreation: MetaWindow | null, timing: AddedTiming): void {
    // Both add paths come through here with the identifiers populated (on
    // Wayland they are null at window-created), so this line is where a
    // blacklist or float-list entry can be read off, including for a window
    // adopted at enable(). Quoted because titles contain spaces, and titleOf
    // trims.
    this.log.debug(
      'added (%s): title="%s" sandboxed=%s gtk=%s wm_class=%s client=%s minimized=%s monitor=%d',
      timing,
      window.get_title() ?? "(null)",
      window.get_sandboxed_app_id() ?? "(null)",
      window.get_gtk_application_id() ?? "(null)",
      window.get_wm_class() ?? "(null)",
      window.get_client_type() === 1 ? "x11" : "wayland",
      window.minimized === true,
      this.readMonitor(window),
    );
    this.addedWindows.add(window);
    // Focus catch-up: a new window is focused before its first frame (see
    // docs/mutter.md, "First frame and spawn"), when the focus handler ignores it.
    // lastFocused is set before the added listeners because their relayout
    // re-runs the maximize policy against getFocused().
    const focusedNow = (global.display.focus_window as MetaWindow | null | undefined) ?? null;
    const caughtUpFocus = focusedNow === window;
    if (caughtUpFocus) {
      this.lastFocused = window;
    }
    const ctx: WindowAddedContext = { focusAtCreation, timing };
    for (const listener of this.addedListeners) {
      listener(window, ctx);
    }
    if (caughtUpFocus && this.lastFocused === window) {
      this.emitFocusChanged(window);
    }
  }

  private emitRemoved(window: MetaWindow, closed: boolean): void {
    for (const listener of this.removedListeners) {
      listener(window, closed);
    }
  }

  private emitMoved(window: MetaWindow): void {
    // A window that has not reached first-frame is not in the layout, so
    // there is nothing to move: it is placed wherever it is then, and
    // lastKnownMonitor is current by then. Emitting would have the
    // Coordinator insert it early and first-frame insert it again: one
    // window, two leaves.
    if (!this.addedWindows.has(window)) return;
    for (const listener of this.movedListeners) {
      listener(window);
    }
  }

  private emitFocusChanged(window: MetaWindow): void {
    for (const listener of this.focusChangedListeners) {
      listener(window);
    }
  }

  private emitUntrackedFocus(window: MetaWindow): void {
    for (const listener of this.untrackedFocusListeners) {
      listener(window);
    }
  }

  private emitFullscreenCleared(window: MetaWindow): void {
    for (const listener of this.fullscreenClearedListeners) {
      listener(window);
    }
  }

  private emitMaximized(window: MetaWindow): void {
    for (const listener of this.maximizedListeners) {
      listener(window);
    }
  }

  private emitMaximizeCleared(window: MetaWindow): void {
    for (const listener of this.maximizeClearedListeners) {
      listener(window);
    }
  }

  private handleMaximizeNotify(window: MetaWindow): void {
    if (!this.tracked.has(window)) return;

    // Only genuine maximize transitions count: the horizontal and vertical
    // notifies of an unmaximize() can land in different main-loop iterations,
    // and the intermediate single-axis state must not re-arm the kept-maximized
    // membership. See docs/mutter.md, "Window signals".
    const now = this.isWindowMaximized(window);
    const prev = this.maximizedState.get(window) ?? false;
    if (now === prev) return;
    this.maximizedState.set(window, now);

    if (now) {
      // Rising edge: the user maximized the window. Only honored once it is a
      // settled tile; apps that spawn maximized are left for LayoutApplier to
      // un-maximize and tile.
      if (this.addedWindows.has(window)) {
        this.maximizedWindows.add(window);
        this.emitMaximized(window);
      }
      return;
    }

    // Falling edge: a kept-maximized window un-maximized manually (a policy
    // un-maximize cleared the membership already) is dropped and re-tiled, as
    // its restored geometry may be stale.
    if (this.maximizedWindows.delete(window)) {
      this.emitMaximizeCleared(window);
    }
  }

  private isWindowMaximized(window: MetaWindow): boolean {
    return Boolean(window.maximized_horizontally || window.maximized_vertically);
  }

  // Checked again at first-frame, not only at window-created: transient
  // dialogs and pickers often set their transient_for link or final window
  // type a beat after creation.
  private isTileable(window: MetaWindow): boolean {
    return shouldTile(window, this.settings);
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
