// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import type { FloatingState } from "../model/FloatingState.js";
import { Logger } from "../model/Logger.js";
import { transientAncestor } from "../model/Transients.js";
import type { MetaWindow } from "../model/types.js";
import type { MotionKind } from "../placement/Animations.js";
import { DeferredRaise } from "../shell/DeferredRaise.js";
import type { WindowTracker } from "../shell/WindowTracker.js";
import type { WorkspaceManager } from "../shell/WorkspaceManager.js";
import type { RelayoutSchedule } from "./RelayoutSchedule.js";

export interface MaximizePolicyHooks {
  // Keeps the set of kept-maximized windows, filled from Mutter's edges.
  tracker: WindowTracker;
  workspaceManager: WorkspaceManager;
  floating: FloatingState;
  relayouts: RelayoutSchedule;
  isLocked: () => boolean;
  isNoTiling: (workspaceId: number, monitorIndex: number) => boolean;
  isFocusMode: (workspaceId: number, monitorIndex: number) => boolean;
  // Un-maximizes a window as one transition from full screen to its tile,
  // moving as `motion`.
  unmaximize: (window: MetaWindow, motion: MotionKind) => void;
  isAnimating: (window: MetaWindow) => boolean;
}

// When a window the user maximized is un-maximized. Maximize is tied to
// window identity, not workspace or monitor, and any number of windows may be
// kept maximized at once (one per workspace and monitor in practice). A kept
// window un-maximizes if and only if focus moves to a *different* window on
// its own workspace AND monitor. A workspace switch, a switch to another
// monitor of the same workspace, and a round trip refocusing the same window
// all keep it maximized.
//
// The policy owns the un-maximizes it has scheduled, and the raise of a
// window that directional focus moved to while one plays.
export class MaximizePolicy {
  private readonly log = new Logger("MaximizePolicy");
  // One in-flight deferred un-maximize per window (see schedule), cancelled
  // on removal and on destroy so no idle fires after teardown.
  private readonly pending = new Map<MetaWindow, number>();
  // The motion of the un-maximize being issued right now.
  private issuing: MotionKind | null = null;
  // A directional-focus raise waiting for an un-maximize animation to end.
  private readonly deferredRaise = new DeferredRaise();

  constructor(private readonly hooks: MaximizePolicyHooks) {}

  destroy(): void {
    for (const sourceId of this.pending.values()) GLib.source_remove(sourceId);
    this.pending.clear();
    this.deferredRaise.cancel();
  }

  forget(window: MetaWindow): void {
    this.cancel(window);
    this.deferredRaise.forget(window);
  }

  // Schedules an un-maximize for every kept window the policy no longer
  // holds for, with `focus` focused.
  //
  // A state predicate, not an event handler: it can become true without any
  // focus change. The focused window can be *moved* onto a kept window's
  // monitor (keyboard move, drag, cross-monitor swap), or a monitor hot-plug
  // can merge the two onto one monitor, which is why every relayout re-runs
  // it rather than relying on the focus signal alone.
  reconcile(focus: MetaWindow | null): void {
    const kept = this.hooks.tracker.getKeptMaximized();
    if (kept.size === 0 || !focus) return;
    for (const km of [...kept]) {
      if (this.shouldUnmaximize(km, focus)) {
        this.schedule(km, this.hooks.relayouts.isOpening(focus) ? "quick" : "deliberate");
      }
    }
  }

  // Takes a window that leaves the layout out of the policy, or a later focus
  // change would un-maximize a window the policy no longer governs.
  release(window: MetaWindow): void {
    this.cancel(window);
    this.hooks.tracker.clearMaximized(window);
  }

  // Drops a scheduled un-maximize of `window`, if any.
  cancel(window: MetaWindow): void {
    const sourceId = this.pending.get(window);
    if (sourceId !== undefined) {
      GLib.source_remove(sourceId);
      this.pending.delete(window);
    }
  }

  // Whether the policy holds `window` maximized, so the layout leaves it out
  // of its frames.
  holdsMaximized(window: MetaWindow): boolean {
    return this.hooks.tracker.isKeptMaximized(window) && this.isMaximizedNonFloating(window);
  }

  // The motion of the un-maximize being issued right now, if any: the
  // re-tile it causes moves the same way.
  motion(): MotionKind | null {
    return this.issuing;
  }

  // Raises the window directional focus moved to: focus alone does not
  // restack, so a floating or self-raising window covering it would leave it
  // buried. When this focus change is about to un-maximize a kept window, the
  // raise waits for that window's stretch animation to end; raised at once,
  // the target would sit on top while the stretch played underneath it.
  raise(target: MetaWindow): void {
    const unmaximizing = [...this.hooks.tracker.getKeptMaximized()].find(
      (km) => this.isMaximizedNonFloating(km) && this.shouldUnmaximize(km, target),
    );
    if (unmaximizing) {
      this.deferredRaise.schedule(
        target,
        unmaximizing,
        (t) => this.hooks.tracker.isManaged(t) && global.display.focus_window === t,
        (w) => this.hooks.isAnimating(w),
      );
    } else {
      this.deferredRaise.cancel();
      target.raise();
    }
  }

  pendingSources(): number {
    return this.pending.size + this.deferredRaise.pendingSources();
  }

  // The policy for one kept window, also re-checked when its un-maximize
  // fires: focus may have moved back, or the window moved, meanwhile.
  //
  // The workspace and monitor are read strictly, with no fallback to the
  // active ones: a window whose place can't be read is kept maximized rather
  // than risk an indeterminate read comparing equal to the focused window's
  // and wrongly un-maximizing it.
  private shouldUnmaximize(km: MetaWindow, newFocus: MetaWindow): boolean {
    const { workspaceManager, floating } = this.hooks;
    if (km === newFocus) return false;
    if (floating.isFloating(km)) return false;
    // A backstop: dialogs normally never reach the policy, because the
    // tracker only reports focus on windows past first-frame and rejects
    // dialogs there. This catches a window that was accepted as a toplevel
    // and only declared its parent afterwards.
    if (transientAncestor(newFocus, (w) => w === km) !== null) {
      this.log.debug(
        "maximize-policy: kept %s — focus on its own child %s",
        km.get_title() ?? "unknown", newFocus.get_title() ?? "unknown",
      );
      return false;
    }

    const kmWorkspace = workspaceManager.getWorkspaceIdForWindowStrict(km);
    const kmMonitor = workspaceManager.getMonitorIndexForWindowStrict(km);
    const newFocusWorkspace = workspaceManager.getWorkspaceIdForWindowStrict(newFocus);
    const newFocusMonitor = workspaceManager.getMonitorIndexForWindowStrict(newFocus);

    if (kmWorkspace === null || newFocusWorkspace === null || kmMonitor === null || newFocusMonitor === null) {
      this.log.debug(
        "maximize-policy: kept %s — indeterminate workspace/monitor",
        km.get_title() ?? "unknown",
      );
      return false;
    }
    if (kmWorkspace !== newFocusWorkspace) {
      this.log.debug(
        "maximize-policy: kept %s (ws=%d mon=%d) — focus on ws=%d mon=%d (workspace mismatch)",
        km.get_title() ?? "unknown", kmWorkspace, kmMonitor, newFocusWorkspace, newFocusMonitor,
      );
      return false;
    }
    if (kmMonitor !== newFocusMonitor) {
      this.log.debug(
        "maximize-policy: kept %s — monitor mismatch (mon=%d vs mon=%d)",
        km.get_title() ?? "unknown", kmMonitor, newFocusMonitor,
      );
      return false;
    }
    // With tiling off nothing needs the room: a maximized window stays so.
    if (this.hooks.isNoTiling(kmWorkspace, kmMonitor)) {
      this.log.debug("maximize-policy: kept %s — tiling off", km.get_title() ?? "unknown");
      return false;
    }
    // In focus mode, focus moving to another window is a promotion, by
    // design: the maximized window becomes a thumbnail, still maximized.
    if (this.hooks.isFocusMode(kmWorkspace, kmMonitor)) {
      this.log.debug("maximize-policy: kept %s — focus mode", km.get_title() ?? "unknown");
      return false;
    }
    return true;
  }

  // Un-maximizes a kept window on its own main-loop turn: never inside a
  // relayout, nor inside notify::focus-window, where it could re-enter
  // Mutter. It stays in the kept set until Mutter's falling edge, which
  // re-tiles it as a manual un-maximize does;
  // UnmaximizeSettles.unmaximizeForRetile says how it animates. `motion` is
  // quick when the window makes room for one that has just opened.
  private schedule(km: MetaWindow, motion: MotionKind): void {
    if (this.pending.has(km)) return;
    const { tracker, relayouts } = this.hooks;

    const sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this.pending.delete(km);
      // Armed before the session locked: an un-maximize must never fire on a
      // screen the user cannot see. The relayout on unlock re-runs
      // reconcile(), which schedules it again if focus is still elsewhere.
      if (this.hooks.isLocked()) {
        relayouts.deferUntilUnlock();
        return GLib.SOURCE_REMOVE;
      }
      // The window may have been closed, released, or re-focused during the
      // turn we waited: re-check before touching it.
      if (!tracker.isManaged(km) || !tracker.isKeptMaximized(km)) {
        return GLib.SOURCE_REMOVE;
      }
      const focused = tracker.getFocused();
      if (!focused || !this.shouldUnmaximize(km, focused)) {
        return GLib.SOURCE_REMOVE;
      }
      // Already un-maximized by some other path while we waited: drop the
      // membership ourselves, since no falling edge is coming.
      if (!this.isMaximizedNonFloating(km)) {
        tracker.clearMaximized(km);
        relayouts.request({ motion });
        return GLib.SOURCE_REMOVE;
      }

      this.log.debug(
        "maximize-policy: un-maximizing %s — focus moved to %s",
        km.get_title() ?? "unknown", focused.get_title() ?? "unknown",
      );
      // Mutter's falling-edge notify clears the kept membership and emits
      // maximize-cleared, which requests the re-tile. Nothing to do here.
      this.issuing = motion;
      try {
        this.hooks.unmaximize(km, motion);
      } finally {
        this.issuing = null;
      }
      return GLib.SOURCE_REMOVE;
    });

    this.pending.set(km, sourceId);
  }

  private isMaximizedNonFloating(window: MetaWindow): boolean {
    return (
      Boolean(window.maximized_horizontally || window.maximized_vertically) &&
      !this.hooks.floating.isFloating(window)
    );
  }
}
