// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import Meta from "gi://Meta";

import * as Main from "resource:///org/gnome/shell/ui/main.js";

import type { FloatingState } from "../model/FloatingState.js";
import { Logger } from "../model/Logger.js";
import { isSizeChange, sameRect, truncRect, withinPixel } from "../model/Rect.js";
import type { MetaWindow, MetaWindowActor, WindowFrame, WorkAreaRect } from "../model/types.js";
import { decideUnmaximizeTakeover, type SizeChangeKind } from "../model/UnmaximizeTakeover.js";
import { canWithdrawSkip, endSizeChange, sizeChangePending, withdrawSkip } from "../shell/ShellPrivate.js";
import { animationsEnabled } from "./Animations.js";
import { clampToMinSize, matchesTarget, readFrame } from "./FrameFit.js";
import type { WindowTransitions } from "./WindowTransition.js";

// Owns placements waiting for an un-maximize to settle, so the move
// can land once the client has answered the size change.

// The longest we wait for a client to commit an un-maximize before moving the
// window anyway. A move sent while the un-maximize configure is in flight is
// dropped, so the move waits for the client's commit (`size-changed`; see
// docs/mutter.md, "Maximize and fullscreen"). This is only the fallback for a
// client that never signals one.
const UNMAXIMIZE_SETTLE_CAP_MS = 200;

// How long a settle's own transition (see unmaximize) waits for the
// window to reach its target: the settle cap, plus room for the second commit.
const SETTLE_TRANSITION_TIMEOUT_MS = UNMAXIMIZE_SETTLE_CAP_MS + 100;

// What a ShellWM size-change effect is for.
function sizeChangeKind(which: unknown): SizeChangeKind {
  switch (which) {
    case Meta.SizeChange.UNMAXIMIZE:
      return "unmaximize";
    case Meta.SizeChange.MAXIMIZE:
      return "maximize";
    case Meta.SizeChange.FULLSCREEN:
      return "fullscreen";
    default:
      return "other";
  }
}

// The frame a size-change effect starts from, as ShellWM passes it (an
// Mtk.Rectangle), or null if it is not one.
function rectFrom(value: unknown): WorkAreaRect | null {
  const r = value as Partial<WorkAreaRect> | null;
  if (
    !r ||
    typeof r.width !== "number" ||
    typeof r.height !== "number" ||
    typeof r.x !== "number" ||
    typeof r.y !== "number" ||
    r.width <= 0 ||
    r.height <= 0
  ) {
    return null;
  }
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

// An un-maximize whose client has not finished answering, and the placement
// waiting on it. The move is attempted at the client's commit, but the cap
// stays armed as a check that it landed: an early attempt must never be the
// only thing between a maximized window and its tile.
interface Settle {
  window: MetaWindow;
  // Where the window should end up, or null while nothing has asked yet (an
  // un-maximize we did not issue, before the relayout it triggers).
  target: WorkAreaRect | null;
  animate: boolean;
  // Lets the landing re-check skip its floating guard for a placement that
  // was *deliberately* aimed at a floating window (LayoutApplier.placeFloating).
  allowFloating: boolean;
  // The client has committed since unmaximize(), so no configure that would
  // swallow a move is in flight.
  committed: boolean;
  // The move has been sent; from here on the settle only checks it arrived.
  moved: boolean;
  // A WindowTransition owns the animation (see unmaximize).
  viaTransition: boolean;
  // Lands without any animation of ours, whatever the placement asks: the
  // shell's effect was abandoned (see onShellSizeChange) and no transition
  // replaced it. A cascade from the restored frame would translate the
  // window before its move commits, drawing it off its monitor.
  still: boolean;
  // The actor we asked the shell not to animate, until that request is either
  // consumed or withdrawn.
  skippedActor: MetaWindowActor | null;
  sizeChangedId: number;
  positionChangedId: number;
  capId: number;
  idleId: number;
}

export interface UnmaximizeSettleHooks {
  floating: FloatingState;
  isManaged: (window: MetaWindow) => boolean;
  isDragging: (window: MetaWindow) => boolean;
  // Whether the layout places the windows where this one is.
  isLaidOut: (window: MetaWindow) => boolean;
  // Whether the window has been placed before: a first placement is left to
  // the shell's open animation.
  isPlaced: (window: MetaWindow) => boolean;
  // Slides a window already moved from `from` to its new position.
  cascade: (window: MetaWindow, from: WorkAreaRect, x: number, y: number) => void;
  // Sends a window within a pixel of its target onto it.
  correctPixels: (window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect) => void;
}

// The un-maximizes whose client has not finished answering, and the
// placement each one holds back until it has: a move sent while the
// un-maximize configure is in flight is dropped. Also takes over the shell's
// size-change effect for an un-maximize of a tiled window.
export class UnmaximizeSettles {
  private readonly log = new Logger("UnmaximizeSettle");
  // At most one un-maximize settle per window. A placement that arrives while
  // one is open retargets it instead of starting another.
  private readonly settles = new Map<MetaWindow, Settle>();
  // Our ShellWM `size-change` handler (see start()), or 0.
  private shellSizeChangeId = 0;

  constructor(
    private readonly transitions: WindowTransitions,
    private readonly hooks: UnmaximizeSettleHooks,
  ) {}

  // Starts listening for the shell's size-change effects. The shell
  // connected its own handler when it started, so ours runs right after it:
  // once the shell has prepared its stretch, and before the client commits.
  start(): void {
    if (this.shellSizeChangeId !== 0) return;
    this.shellSizeChangeId = global.window_manager.connect(
      "size-change",
      (_wm: unknown, actor: MetaWindowActor, which: unknown, oldFrame: unknown) =>
        this.onShellSizeChange(actor, which, oldFrame),
    );
  }

  // So no settle fires after teardown.
  destroy(): void {
    if (this.shellSizeChangeId !== 0) {
      global.window_manager.disconnect(this.shellSizeChangeId);
      this.shellSizeChangeId = 0;
    }
    for (const window of [...this.settles.keys()]) {
      this.endSettle(window);
    }
  }

  forget(window: MetaWindow): void {
    this.endSettle(window);
  }

  has(window: MetaWindow): boolean {
    return this.settles.has(window);
  }

  pendingSources(): number {
    let armed = 0;
    for (const s of this.settles.values()) armed += (s.capId !== 0 ? 1 : 0) + (s.idleId !== 0 ? 1 : 0);
    return armed;
  }

  // A placement for a window whose un-maximize is still being answered: a move
  // now would be dropped (see docs/mutter.md, "Maximize and fullscreen"), so
  // the settle is retargeted and moves it at the client's commit. The wait does
  // not restart, so a burst of relayouts cannot hold the window back. False
  // when the settle is done and the placement takes the ordinary path.
  retarget(window: MetaWindow, target: WorkAreaRect, animate: boolean, allowFloating: boolean): boolean {
    const settle = this.settles.get(window);
    if (!settle) return false;
    // A transition is waiting for this window to arrive: point it at the
    // newest target. If it ended or was canceled meanwhile, the landing falls
    // back to the plain animation.
    if (settle.viaTransition && this.transitions.isActive(window)) {
      if (!sameRect(settle.target, target)) {
        this.transitions.retarget(window, clampToMinSize(window, target));
      }
    } else {
      settle.viaTransition = false;
    }
    const retargeted = !sameRect(settle.target, target);
    settle.target = target;
    settle.animate = animate && !settle.viaTransition && !settle.still;
    settle.allowFloating = allowFloating;

    if (!settle.committed) {
      if (retargeted) {
        this.log.debug(
          "settle for %s retargeted -> %dx%d+%d+%d (client has not committed yet)",
          window.get_title() ?? "unknown",
          target.width,
          target.height,
          target.x,
          target.y,
        );
      }
      return true;
    }
    // Committed, and already heading for this very frame: the settle is
    // only checking that it arrives.
    if (settle.moved && !retargeted) return true;
    // Committed while our transition still covers the window: land under
    // it now, rather than letting the ordinary path cancel it and start over
    // from the restored frame.
    if (settle.viaTransition) {
      settle.moved = false;
      this.landSettle(settle, "commit");
      return true;
    }
    // Committed, so nothing is in flight that would drop a move: the settle
    // has done its job, and this placement takes the ordinary path.
    this.endSettle(window);
    return false;
  }

  // For a window just un-maximized by someone else (Super+Down, the title bar,
  // the maximize policy), before the relayout that re-tiles it: that move would
  // be dropped. `maximizedRect` is the frame a maximized window has on its
  // monitor; one no longer showing it has already committed (an X11 client can,
  // inside unmaximize()) and would wait out the cap for a signal already sent.
  awaitCommit(window: MetaWindow, maximizedRect: WorkAreaRect): void {
    if (this.settles.has(window)) return;
    if (!withinPixel(readFrame(window), maximizedRect)) return;
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);
    this.log.debug(
      "settle for %s opened: un-maximized elsewhere, waiting for the client's commit",
      window.get_title() ?? "unknown",
    );
  }

  // The shell has prepared its size-change effect (ShellWM `size-change`). For
  // an un-maximize of a tiled window we did not start, the still-pending
  // stretch is abandoned for the transition the maximize policy plays, as it
  // draws past the work area (see docs/mutter.md, "Maximize and fullscreen").
  // The settle holds the relayout's move until the commit (see LayoutApplier.place).
  private onShellSizeChange(actor: MetaWindowActor, which: unknown, oldFrame: unknown): void {
    const window = actor.get_meta_window();
    if (!window) return;
    // A maximized window is left out of relayouts, so nothing else would end
    // a cascade following its frame, which would go on drawing it toward its
    // old tile over the shell's own animation.
    this.transitions.handOverCascade(window);
    const decision = decideUnmaximizeTakeover({
      change: sizeChangeKind(which),
      tiled:
        this.hooks.isManaged(window) &&
        !this.hooks.floating.isFloating(window) &&
        this.hooks.isLaidOut(window),
      dragging: this.hooks.isDragging(window),
      placed: this.hooks.isPlaced(window),
      ours: this.settles.has(window),
      inFlight: this.settles.has(window) || this.transitions.isActive(window),
      mapping: this.transitions.isMapping(window),
      shellPending: sizeChangePending(actor),
      animationsOn: animationsEnabled(),
    });
    const title = window.get_title() ?? "unknown";
    if (decision.action === "cancel") {
      // Maximized (or made fullscreen) again mid un-maximize. Nothing else would
      // stop our transition (the relayout skips kept-maximized windows), and the
      // shell's stretch would draw the full-screen buffer under the tile's scale
      // (see docs/mutter.md, "Maximize and fullscreen"). While the un-maximize
      // commit is pending both go, and the window returns unanimated.
      const commitPending = this.settles.get(window)?.committed === false;
      this.transitions.cancel(window);
      this.endSettle(window);
      const abandon = commitPending && sizeChangePending(actor);
      if (abandon) endSizeChange(actor);
      this.log.debug(
        "%s maximized again mid un-maximize: own transition cancelled, shell effect %s",
        title,
        abandon ? "abandoned (un-maximize commit still pending)" : "kept",
      );
      return;
    }
    if (decision.action === "leave") {
      if (which === Meta.SizeChange.UNMAXIMIZE && this.hooks.isPlaced(window)) {
        this.log.debug("un-maximize of %s: shell effect kept (%s)", title, decision.reason);
      }
      return;
    }

    // The frame the shell's snapshot was taken from: still the maximized one,
    // since the client has not committed yet.
    const from = rectFrom(oldFrame) ?? readFrame(window);
    endSizeChange(actor);
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);
    if (decision.action === "transition" && this.startRetileTransition(settle, from, () => {})) {
      this.log.debug("un-maximize of %s: shell effect replaced by own transition", title);
      return;
    }
    settle.still = true;
    this.log.debug(
      "un-maximize of %s: shell effect abandoned, no animation (%s)",
      title,
      decision.action === "abandon" ? "animations off" : "transition refused",
    );
  }

  // Covers an un-maximize whose target the relayout has yet to supply with
  // one transition from `from` (the maximized frame) to wherever the window
  // lands. `apply` is the un-maximize itself, or nothing when it is already
  // under way. The transition waits for the window to arrive, so the
  // intermediate restore never shows.
  private startRetileTransition(settle: Settle, from: WorkAreaRect, apply: () => void): boolean {
    const started = this.transitions.start(settle.window, from, null, apply, {
      awaitArrival: true,
      commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS,
    });
    if (started) settle.viaTransition = true;
    return started;
  }

  // Un-maximizes a kept-maximized window for MaximizePolicy, so the relayout
  // re-tiling it lands through a settle, with one transition from full screen
  // to the tile. The shell's own effect is skipped (see docs/mutter.md,
  // "Maximize and fullscreen"); the target comes from that relayout. Meant for
  // its own main-loop turn, outside any relayout.
  unmaximizeForRetile(window: MetaWindow): void {
    this.endSettle(window);
    const settle = this.newSettle(window, null, false, false);
    this.settles.set(window, settle);
    this.armSettle(settle);

    const unmaximize = (): void => {
      window.unmaximize();
    };
    const title = window.get_title() ?? "unknown";
    const animationsOn = animationsEnabled();
    let fallback = "animations off";
    if (animationsOn) {
      if (!this.hooks.isPlaced(window)) fallback = "never placed";
      else if (this.transitions.isMapping(window)) fallback = "map animation in flight";
      else if (!this.skipShellEffect(settle)) fallback = "shell effect cannot be skipped";
      else if (this.startRetileTransition(settle, readFrame(window), unmaximize)) {
        this.log.debug("policy un-maximize for %s: own transition", title);
        return;
      } else {
        fallback = "transition refused";
        this.releaseSkip(settle);
      }
    }
    // With animations off, no animation at all: the shell's stretch would be
    // cut short by the move at the commit and draw the window off its monitor.
    if (!animationsOn && this.skipShellEffect(settle)) {
      this.log.debug("policy un-maximize for %s: no animation (animations off)", title);
    } else {
      this.log.debug("policy un-maximize for %s: shell effect (%s)", title, fallback);
    }
    unmaximize();
  }

  // Un-maximizes `frame.window` and moves it to `frame` once the client has
  // committed. With animation it is one transition from the maximized frame,
  // snapshotted before unmaximize() and waiting for the window to *arrive*. The
  // shell's stretch is skipped: the move to the tile would cut it short (see
  // docs/mutter.md, "Maximize and fullscreen"). A window that spawned maximized
  // gets none of ours (the shell's open animation covers it) and its stretch is
  // skipped too, safely: its map effect has started by first-frame (see
  // docs/mutter.md, "First frame and spawn").
  unmaximize(frame: WindowFrame, animate: boolean, firstPlacement: boolean, allowFloating: boolean): void {
    const window = frame.window;
    // Maximized again while an earlier settle was open: that one is stale.
    this.endSettle(window);

    const target = truncRect(frame);
    this.log.debug(
      "deferred resize for %s -> %dx%d+%d+%d (was maximized)",
      window.get_title() ?? "unknown",
      target.width,
      target.height,
      target.x,
      target.y,
    );

    const settle = this.newSettle(window, target, animate, allowFloating);
    this.settles.set(window, settle);
    // Listen before unmaximize(): a client can commit from inside the call.
    this.armSettle(settle);

    const unmaximize = (): void => {
      window.unmaximize();
    };
    if (animate && this.startSettleTransition(settle, unmaximize)) return;
    // A first placement, or animations off: no animation of the shell's
    // either (see unmaximizeForRetile for the animations-off case).
    if (firstPlacement || !animationsEnabled()) this.skipShellEffect(settle);
    unmaximize();
  }

  // Asks the shell not to play its size-change effect for this window's
  // coming un-maximize. All or nothing: without the shell's record of skipped
  // actors, a skip the shell never consumed could not be withdrawn (see
  // releaseSkip).
  private skipShellEffect(settle: Settle): boolean {
    const actor = settle.window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || !canWithdrawSkip()) return false;
    Main.wm.skipNextEffect(actor);
    settle.skippedActor = actor;
    return true;
  }

  private startSettleTransition(settle: Settle, unmaximize: () => void): boolean {
    const { window, target } = settle;
    if (!target) return false;
    // The shell's map animation still owns the actor.
    if (this.transitions.isMapping(window)) return false;
    if (!this.skipShellEffect(settle)) return false;

    const from = readFrame(window);
    const started = this.transitions.start(window, from, clampToMinSize(window, target), unmaximize, {
      awaitArrival: true,
      commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS,
    });
    if (!started) {
      this.releaseSkip(settle);
      return false;
    }
    settle.viaTransition = true;
    // The transition animates the landing; the settle only moves the window.
    settle.animate = false;
    return true;
  }

  private newSettle(
    window: MetaWindow,
    target: WorkAreaRect | null,
    animate: boolean,
    allowFloating: boolean,
  ): Settle {
    return {
      window,
      target,
      animate,
      allowFloating,
      committed: false,
      moved: false,
      viaTransition: false,
      still: false,
      skippedActor: null,
      sizeChangedId: 0,
      positionChangedId: 0,
      capId: 0,
      idleId: 0,
    };
  }

  // Connects the commit listener and the cap. The commit is handled on an idle,
  // not inside the `size-changed` emission, which would re-enter Mutter (see
  // docs/mutter.md, "Window signals"). Not lock-gated: this decides only *when*
  // to apply a target computed before the settle began, so landing mid-lock is
  // harmless and invisible until unlock.
  private armSettle(settle: Settle): void {
    const { window } = settle;
    const onCommit = (): void => {
      if (this.settles.get(window) !== settle || settle.idleId !== 0) return;
      settle.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        settle.idleId = 0;
        this.landSettle(settle, "commit");
        return GLib.SOURCE_REMOVE;
      });
    };
    settle.sizeChangedId = window.connect("size-changed", onCommit);
    // Once our move is out, a move that only changes position reports itself
    // through position-changed alone, and the check that it arrived must see
    // it. Before that it cannot count as the commit, since Mutter can move a
    // window ahead of the client's answer.
    settle.positionChangedId = window.connect("position-changed", () => {
      if (settle.moved) onCommit();
    });
    settle.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNMAXIMIZE_SETTLE_CAP_MS, () => {
      settle.capId = 0;
      this.landSettle(settle, "cap");
      return GLib.SOURCE_REMOVE;
    });
  }

  private landSettle(settle: Settle, reason: "commit" | "cap"): void {
    const { window } = settle;
    if (this.settles.get(window) !== settle) return;
    if (reason === "commit") settle.committed = true;

    const target = settle.target;
    if (!target) {
      // Nothing has asked for a placement yet. Once committed, the next one
      // goes through unhindered; at the cap there is nothing left to wait for.
      if (reason === "cap") this.endSettle(window);
      return;
    }

    // The window may have been closed, floated, or dropped from tracking
    // during the settle.
    if (!settle.allowFloating && this.hooks.floating.isFloating(window)) {
      this.endSettle(window);
      return;
    }
    if (!this.hooks.isManaged(window)) {
      this.endSettle(window);
      return;
    }

    const current = readFrame(window);
    if (this.hasLanded(settle, current, target)) {
      this.landed(settle, current, target, reason);
      return;
    }
    const title = window.get_title() ?? "unknown";

    if (settle.moved) {
      // Our move is still on its way (this commit was an intermediate one);
      // the cap checks again.
      if (reason === "commit") return;
      this.log.debug("deferred resize for %s did not land by the cap; re-applying without animation", title);
      // Not a transition the settle handed off: that one ends on its own
      // timeout, in a forced crossfade. Canceling it would drop the snapshot
      // and snap the window into place.
      if (!settle.viaTransition || !this.transitions.isActive(window)) {
        this.transitions.cancel(window);
      }
      window.move_resize_frame(false, target.x, target.y, target.width, target.height);
      this.endSettle(window);
      return;
    }

    // The tile differs from the restored frame (the layout changed while the
    // window was maximized, or this is a float placement). Marked before the
    // call: a position-only move emits position-changed from inside
    // move_resize_frame (see docs/mutter.md, "Window signals"), and the check
    // that the move arrived must already be listening for it.
    settle.moved = true;
    window.move_resize_frame(false, target.x, target.y, target.width, target.height);
    if (settle.animate && !this.transitions.isActive(window)) {
      // Same map-animation guard as LayoutApplier.place: the cascade would
      // cut a fade-in short.
      if (this.transitions.isMapping(window)) {
        this.log.debug(
          "deferred resize for %s lands without animation: shell map animation in flight",
          title,
        );
      } else if (isSizeChange(current, target)) {
        // A cascade only translates: its offset applies at once, while the
        // window is still drawn at the size it is leaving until the client
        // commits the new one, so it would be drawn off its tile, even off
        // its monitor. Land it unanimated.
        this.log.debug(
          "deferred resize for %s lands without animation: size changes, a cascade cannot animate it",
          title,
        );
      } else {
        this.hooks.cascade(window, current, target.x, target.y);
      }
    }
    // At the cap there is no later point to check from.
    if (reason === "cap") this.endSettle(window);
  }

  // The window has taken the settle's target, as far as its client allows.
  private landed(
    settle: Settle,
    current: WorkAreaRect,
    target: WorkAreaRect,
    reason: "commit" | "cap",
  ): void {
    const { window } = settle;
    const title = window.get_title() ?? "unknown";
    if (!settle.moved) {
      // Already home: a window we tiled and the user then maximized has the
      // tile as its *pre-maximize* geometry, so unmaximize() restores it to
      // this frame on its own. Touching it would cut the shell's un-maximize
      // animation short through the cascade's remove_all_transitions, turning
      // a smooth un-maximize into a snap.
      this.log.debug(
        "deferred resize skipped for %s (already at tile; %s)",
        title,
        settle.viaTransition ? "our transition animates it" : "the shell's un-maximize animation owns it",
      );
    } else {
      this.log.debug(
        "deferred resize for %s landed (%s%s)",
        title,
        reason,
        withinPixel(current, target) ? "" : ", clamped to its minimum size",
      );
    }
    // A transition the settle handed off is waiting for the window to reach
    // the target it was given. Where the client clamped the size, Mutter also
    // shifted the window to keep it on screen, so that target is never
    // reached: point the transition at where the window really is, which
    // starts its crossfade. A transition already animating ignores this.
    if (settle.viaTransition) this.transitions.retarget(window, current);
    this.endSettle(window);
    // Landed allows 1px, and the restored frame can be that far off a tile
    // that changed while the window was maximized. After endSettle, since a
    // pure move emits position-changed from inside move_resize_frame.
    if (withinPixel(current, target)) this.hooks.correctPixels(window, current, target);
  }

  // The single teardown for a settle: landing, the cap, supersession, the
  // window going away, and disable all come through here. It disconnects only
  // its own handlers, since WindowTransitions listens to the same two signals
  // on the same window.
  private endSettle(window: MetaWindow): void {
    const settle = this.settles.get(window);
    if (!settle) return;
    this.settles.delete(window);
    for (const id of [settle.sizeChangedId, settle.positionChangedId]) {
      if (id === 0) continue;
      try {
        window.disconnect(id);
      } catch {
        // The window was finalized under us; nothing left to disconnect.
      }
    }
    settle.sizeChangedId = 0;
    settle.positionChangedId = 0;
    if (settle.capId !== 0) {
      GLib.source_remove(settle.capId);
      settle.capId = 0;
    }
    if (settle.idleId !== 0) {
      GLib.source_remove(settle.idleId);
      settle.idleId = 0;
    }
    this.releaseSkip(settle);
  }

  // Withdraws a skipNextEffect request the shell has not consumed: it applies
  // to the actor's next effect of *any* kind, so one left behind would eat the
  // window's close or minimize animation later. See docs/mutter.md,
  // "Animations and effects".
  private releaseSkip(settle: Settle): void {
    if (settle.skippedActor === null) return;
    withdrawSkip(settle.skippedActor);
    settle.skippedActor = null;
  }

  // Whether the window has taken the settle's target, as far as its client
  // allows. Once our move is out, a size explained by the client's minimum
  // counts as landed wherever Mutter shifted the window; never before the move,
  // since a restored frame that merely has that size can be anywhere. See
  // matchesTarget for the clamped axes.
  private hasLanded(settle: Settle, current: WorkAreaRect, target: WorkAreaRect): boolean {
    return matchesTarget(settle.window, current, target, settle.moved);
  }
}
