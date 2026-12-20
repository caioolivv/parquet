// SPDX-License-Identifier: GPL-3.0-or-later

import type { FloatingState } from "./FloatingState.js";
import { Logger } from "./Logger.js";
import type { MetaWindow, MetaWindowActor } from "./types.js";
import { WindowFilter } from "./WindowFilter.js";

export type WindowAddedContext = {
  focusAtCreation: MetaWindow | null;
  // How this window reached the layout. "first-frame" is a window that was
  // just created and is about to be tiled for the first time, so its frame
  // still holds the size the app asked for. "adopted" is a window that was
  // already open when we started to manage it (at enable, or when a blacklist
  // rule stopped matching it): its frame is whatever it was left at, which says
  // nothing about the app's preference.
  timing: AddedTiming;
};
export type AddedTiming = "first-frame" | "adopted";
type WindowAddedCallback = (window: MetaWindow, ctx: WindowAddedContext) => void;
type WindowCallback = (window: MetaWindow) => void;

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
  private readonly filter: WindowFilter;
  private readonly floating: FloatingState | undefined;
  private readonly tracked = new Set<MetaWindow>();
  // Windows that have completed their add (passed first-frame and entered the
  // layout). A window only becomes a maximize-keep candidate once added, so
  // apps that spawn maximized are tiled normally instead of being kept
  // full-screen forever. It is also what makes focus count: the focus
  // handler and getFocused() only ever see added windows (PR-45).
  private readonly addedWindows = new Set<MetaWindow>();

  constructor(filter?: WindowFilter, floating?: FloatingState) {
    // WindowFilter is the single authority on whether a window may ever tile.
    // Default-construct one so tileability checks never silently no-op when a
    // caller omits the filter.
    this.filter = filter ?? new WindowFilter();
    this.floating = floating;
  }
  private readonly displaySignalIds: number[] = [];
  private readonly windowSignals = new Map<MetaWindow, WindowSignals>();
  private readonly addedListeners = new Set<WindowAddedCallback>();
  private readonly removedListeners = new Set<WindowCallback>();
  private readonly movedListeners = new Set<WindowCallback>();
  private readonly focusChangedListeners = new Set<WindowCallback>();
  private readonly maximizeClearedListeners = new Set<WindowCallback>();
  private readonly maximizedListeners = new Set<WindowCallback>();
  private readonly fullscreenClearedListeners = new Set<WindowCallback>();
  private readonly untrackedFocusListeners = new Set<WindowCallback>();

  // Focus at window-created time, keyed by window, until first-frame fires.
  private readonly pendingFocusAtCreation = new Map<MetaWindow, MetaWindow | null>();
  // Last-known monitor index per window, used to debounce position-changed
  // and detect inter-monitor moves regardless of which signal fires first.
  private readonly lastKnownMonitor = new Map<MetaWindow, number>();
  // Last-known maximized (H||V) state per window, used for edge detection in
  // handleMaximizeNotify so a single-axis intermediate notify during
  // unmaximize() can't re-arm a window's kept-maximized membership.
  private readonly maximizedState = new Map<MetaWindow, boolean>();
  private lastFocused: MetaWindow | null = null;
  // The position-changed fallback warning is logged once per enable.
  private warnedMonitorFallback = false;
  // Windows the user has maximized. Maximize is tied to window identity, not
  // workspace: a window in this set stays maximized (and is excluded from
  // relayout by the Coordinator) until focus moves to a different window on
  // its own workspace and monitor, it is moved, or it is manually
  // un-maximized. Any number of windows can be kept concurrently — one per
  // (workspace, monitor) in practice, though nothing enforces that here.
  private readonly maximizedWindows = new Set<MetaWindow>();

  start(initialWindows: MetaWindow[]): void {
    if (this.displaySignalIds.length === 0) {
      const focusId = global.display.connect(
        "notify::focus-window",
        () => {
          const focused = global.display.focus_window as MetaWindow | null | undefined ?? null;
          // Gated on *added*, not merely tracked. A window is tracked from
          // window-created, but on Wayland a dialog is indistinguishable from
          // a toplevel until first-frame, where WindowFilter rejects it
          // (PR-40) — and in practice Mutter focuses a new window *before*
          // its first frame. Gating on `tracked` therefore let a child
          // window, focused in that gap, count as "a different window on the
          // same workspace and monitor" and un-maximize its own parent
          // (PR-45). A window that has not reached first-frame is not in the
          // layout and cannot compete for a tile, so it must not move
          // lastFocused; emitAdded catches up for the windows that do make it.
          if (focused && this.addedWindows.has(focused)) {
            this.lastFocused = focused;
            this.emitFocusChanged(focused);
          } else if (focused) {
            this.emitUntrackedFocus(focused);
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
  // or by its app (focus mode promotes a thumbnail that does, PR-57b).
  onMaximized(callback: WindowCallback): () => void {
    this.maximizedListeners.add(callback);
    return () => {
      this.maximizedListeners.delete(callback);
    };
  }

  // Fires when an added window leaves full screen. Mutter restores it to the
  // frame it had before, which for a focus-mode thumbnail that went full
  // screen is its hidden square, not where the layout now puts it (PR-57b).
  onFullscreenCleared(callback: WindowCallback): () => void {
    this.fullscreenClearedListeners.add(callback);
    return () => {
      this.fullscreenClearedListeners.delete(callback);
    };
  }

  // Fires when focus moves to a window that is not in the layout: a dialog,
  // a transient, or a window not yet at its first frame. lastFocused is left
  // alone (see the focus handler); focus mode uses it to promote the parent
  // of a dialog whose parent is a thumbnail (PR-57b).
  onUntrackedFocus(callback: WindowCallback): () => void {
    this.untrackedFocusListeners.add(callback);
    return () => {
      this.untrackedFocusListeners.delete(callback);
    };
  }

  getFocused(): MetaWindow | null {
    return this.lastFocused;
  }

  // The window that has keyboard focus *right now*, but only if we manage it.
  //
  // Deliberately different from getFocused(), which returns the last *added*
  // window to hold focus and is sticky by design (the maximize policy needs
  // that). Sticky is wrong for a user command: when focus sits on a window we
  // do not manage — a dialog, or an app the blacklist keeps out of the layout
  // — a keybinding must do nothing rather than act on whichever tiled window
  // happened to be focused before it.
  getFocusedManaged(): MetaWindow | null {
    const focused = global.display.focus_window as MetaWindow | null | undefined ?? null;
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

  release(window: MetaWindow): void {
    this.untrackWindow(window, true);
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
      this.log.debug("skipped (not tileable or already tracked): %s", window.get_title?.() ?? "unknown");
      this.pendingFocusAtCreation.delete(window);
      return;
    }

    this.tracked.add(window);
    this.log.debug("tracking: %s (%s)", window.get_title?.() ?? "unknown", addedTiming);

    const unmanagedId = window.connect("unmanaged", () => {
      this.untrackWindow(window, true);
    });

    const workspaceChangedId = window.connect("workspace-changed", () => {
      if (this.tracked.has(window)) {
        this.log.debug(
          "moved: %s workspace changed (added=%s)",
          window.get_title?.() ?? "unknown", this.addedWindows.has(window),
        );
        this.emitMoved(window);
      }
    });

    // Mutter's property is `main-monitor`. There is no `monitor` property, and
    // connecting to the notify of one that does not exist succeeds silently and
    // never fires, which is what this used to do. That left position-changed
    // as the only monitor signal, and position-changed is emitted *before*
    // Mutter recomputes the main monitor: get_monitor() inside it still
    // returns the monitor the window just left. Every cross-monitor move was
    // read one step late, so a relayout that moved a window to monitor 1 was
    // reported as a move to 0, re-homed it there, and the next relayout moved
    // it back: an endless flip-flop (PR-52, PR-53). notify::main-monitor fires
    // once the value is current, and only when it actually changes.
    //
    // position-changed stays only as a fallback for a Mutter without the
    // property; GJS exposes GObject properties as accessors, so `in` detects it.
    const hasMainMonitor = "main_monitor" in window;
    const monitorSignal = hasMainMonitor ? "notify::main-monitor" : "position-changed";
    if (!hasMainMonitor && !this.warnedMonitorFallback) {
      // The fallback reads monitors one step late, which is exactly what made
      // windows bounce between monitors; say so once, so a relayout storm on
      // such a Mutter has an explanation in the journal.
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

    // Track user-driven maximize so the Coordinator can keep the window
    // full-screen across relayouts. A window that spawns maximized never
    // joins maximizedWindows because handleMaximizeNotify only honors a
    // rising edge once the window is in addedWindows (past first-frame) —
    // see the addedWindows comment below.
    const onMaximizeNotify = (): void => this.handleMaximizeNotify(window);
    const maximizedHId = window.connect("notify::maximized-horizontally", onMaximizeNotify);
    const maximizedVId = window.connect("notify::maximized-vertically", onMaximizeNotify);
    const fullscreenId = window.connect("notify::fullscreen", () => {
      if (!this.addedWindows.has(window)) return;
      if (window.is_fullscreen?.() === true) this.emitMaximized(window);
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

  private deferAddedUntilFirstFrame(
    window: MetaWindow,
    signals: WindowSignals,
  ): void {
    const actor =
      typeof window.get_compositor_private === "function"
        ? window.get_compositor_private() as MetaWindowActor | null
        : null;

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

  private untrackWindow(window: MetaWindow, emitRemoved: boolean): void {
    if (!this.tracked.has(window)) {
      return;
    }

    this.log.debug("untracking: %s", window.get_title?.() ?? "unknown");
    this.tracked.delete(window);
    this.addedWindows.delete(window);
    this.maximizedState.delete(window);
    this.floating?.remove(window);
    this.lastKnownMonitor.delete(window);
    // Also drop any pending focus snapshot so windows untracked before
    // first-frame (rejected dialogs, or windows destroyed mid-creation) don't
    // leak Map entries holding window/focus-window refs.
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
    // The frame is what says *why* the monitor changed: a frame straddling a
    // monitor edge (a client refusing a tile narrower than its minimum size)
    // reads very differently from one sitting wholly on the new monitor.
    const r = window.get_frame_rect?.();
    this.log.debug(
      "moved: %s monitor %s -> %d via %s, frame %s (added=%s)",
      window.get_title?.() ?? "unknown", String(previous), current, source,
      r ? `${r.width}x${r.height}+${r.x}+${r.y}` : "unknown",
      this.addedWindows.has(window),
    );
    this.emitMoved(window);
  }

  private readMonitor(window: MetaWindow): number {
    if (typeof window.get_monitor === "function") {
      const idx = window.get_monitor();
      return typeof idx === "number" && idx >= 0 ? idx : 0;
    }
    return 0;
  }

  // Re-evaluate tileability at the moment the window is about to be tiled
  // (first-frame). A window that was tileable at window-created may have since
  // become a transient dialog / picker, so reject it here before it ever
  // enters the layout. It was never tiled, so untrack without emitting removed.
  private emitAddedIfStillTileable(window: MetaWindow): void {
    if (!this.isTileable(window)) {
      this.log.debug(
        "no longer tileable at first-frame, dropping: %s",
        window.get_title?.() ?? "unknown",
      );
      this.untrackWindow(window, false);
      return;
    }
    const focusAtCreation = this.pendingFocusAtCreation.get(window) ?? null;
    this.pendingFocusAtCreation.delete(window);
    this.emitAdded(window, focusAtCreation, "first-frame");
  }

  private emitAdded(
    window: MetaWindow,
    focusAtCreation: MetaWindow | null,
    timing: AddedTiming,
  ): void {
    // The one place that can print what a blacklist / float-list entry needs to
    // contain: on Wayland the title and all three identifiers are null at
    // window-created, and both add paths funnel through here after they are
    // populated. It must live here rather than on the first-frame path, because
    // a window adopted at enable() reaches emitAdded directly — and that is
    // exactly the window someone is looking at when they ask what to write to
    // exclude it. Quoted because titles contain spaces, and titleOf trims.
    this.log.debug(
      'added (%s): title="%s" sandboxed=%s gtk=%s wm_class=%s client=%s minimized=%s monitor=%d',
      timing,
      window.get_title?.() ?? "(null)",
      window.get_sandboxed_app_id?.() ?? "(null)",
      window.get_gtk_application_id?.() ?? "(null)",
      window.get_wm_class?.() ?? "(null)",
      window.get_client_type?.() === 1 ? "x11" : "wayland",
      window.minimized === true,
      this.readMonitor(window),
    );
    this.addedWindows.add(window);
    // Focus catch-up. The focus handler ignores windows that are not added
    // yet, and in practice a new window is focused before its first frame
    // (measured for GTK on Wayland), so the notify that mattered has already
    // come and gone. Correct in either order: if focus arrives after the add,
    // the handler takes it as usual. Without this, a new window opened over a
    // kept-maximized one would never un-maximize it.
    // lastFocused is set *before* the added listeners because the Coordinator
    // relays out from its add listener, and that relayout re-runs the maximize
    // policy against getFocused(); the event itself follows, once the window
    // is in the layout.
    const focusedNow = global.display.focus_window as MetaWindow | null | undefined ?? null;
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

  private emitRemoved(window: MetaWindow): void {
    for (const listener of this.removedListeners) {
      listener(window);
    }
  }

  private emitMoved(window: MetaWindow): void {
    // A window that has not reached first-frame is not in the layout yet, so
    // there is nothing to move: it is placed wherever it is at first-frame,
    // and lastKnownMonitor (already updated by the caller) is current by then.
    // Emitting anyway made the Coordinator insert it early, and first-frame
    // then inserted it a second time: one window, two leaves. That is the
    // phantom half-tile an XWayland client restoring its saved position on
    // another monitor produced (PR-52).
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

    // Act only on genuine maximize transitions. unmaximize() clears the
    // horizontal and vertical properties separately, and on Wayland those
    // notifies can land in different main-loop iterations (the client must ack
    // first — same reason LayoutApplier defers its resize). Treating "maximized"
    // as H||V on every notify would let the intermediate single-axis state
    // re-arm the window's kept-maximized membership mid-unmaximize, and an
    // interleaved relayout could then wrongly re-exclude the window. Edge
    // detection avoids that.
    const now = this.isWindowMaximized(window);
    const prev = this.maximizedState.get(window) ?? false;
    if (now === prev) return;
    this.maximizedState.set(window, now);

    if (now) {
      // Rising edge — user maximized the window. Only honor it once the window
      // is a settled tile; apps that spawn maximized (maximize during initial
      // mapping, before emitAdded) are left for LayoutApplier to un-maximize
      // and tile, not kept full-screen.
      if (this.addedWindows.has(window)) {
        this.maximizedWindows.add(window);
        this.emitMaximized(window);
      }
      return;
    }

    // Falling edge — window un-maximized. If it was a kept-maximized window
    // (i.e. a manual un-maximize, not a policy-driven one where the
    // membership was already cleared), drop it and ask the Coordinator to
    // re-tile it; its restored geometry may be stale if the tree changed
    // while it was maximized.
    if (this.maximizedWindows.delete(window)) {
      this.emitMaximizeCleared(window);
    }
  }

  private isWindowMaximized(window: MetaWindow): boolean {
    return Boolean(window.maximized_horizontally || window.maximized_vertically);
  }

  // WindowFilter owns all "should this window ever tile" decisions (window
  // type, parentage, attached-dialog, skip-taskbar, override-redirect, and the
  // app_id/wm_class blacklist). This must be re-evaluated at first-frame, not
  // only at window-created: transient dialogs and pickers often establish their
  // transient_for link / final window type a beat after creation.
  private isTileable(window: MetaWindow): boolean {
    return this.filter.shouldTile(window);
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
