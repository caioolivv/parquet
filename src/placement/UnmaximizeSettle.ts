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

// The longest we wait for a client to commit an un-maximize before moving the
// window anyway. A move_resize_frame sent while the un-maximize configure is
// still in flight is silently dropped (PR-33), so the move waits for the
// client's commit (`size-changed`), which in practice arrives 10-25ms after
// unmaximize(). This is only the fallback for a client that never signals one.
const UNMAXIMIZE_SETTLE_CAP_MS = 200;

// How long a settle's own transition (see unmaximize) waits for the
// window to reach its target: the settle cap, plus room for the second commit.
const SETTLE_TRANSITION_TIMEOUT_MS = UNMAXIMIZE_SETTLE_CAP_MS + 100;

// What a ShellWM size-change effect is for.
function sizeChangeKind(which: unknown): SizeChangeKind {
  switch (which) {
    case Meta.SizeChange.UNMAXIMIZE: return "unmaximize";
    case Meta.SizeChange.MAXIMIZE: return "maximize";
    case Meta.SizeChange.FULLSCREEN: return "fullscreen";
    default: return "other";
  }
}

// The frame a size-change effect starts from, as ShellWM passes it (an
// Mtk.Rectangle), or null if it is not one.
function rectFrom(value: unknown): WorkAreaRect | null {
  const r = value as Partial<WorkAreaRect> | null;
  if (!r || typeof r.width !== "number" || typeof r.height !== "number" ||
    typeof r.x !== "number" || typeof r.y !== "number" || r.width <= 0 || r.height <= 0) {
    return null;
  }
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

// An un-maximize whose client has not finished answering yet, and the
// placement waiting on it.
//
// The move is attempted at the client's commit, but the cap stays armed
// regardless, as a check that the move landed. An early attempt must never be
// the only thing standing between a maximized window and its tile: PR-33's
// rule, after early attempts that consumed the fallback left windows stuck at
// their restored size.
interface Settle {
  window: MetaWindow;
  // Where the window should end up, or null while nothing has asked yet (an
  // un-maximize we did not issue, before the relayout it triggers).
  target: WorkAreaRect | null;
  animate: boolean;
  // Lets the landing re-check skip its floating guard for a placement that
  // was *deliberately* aimed at a floating window (LayoutApplier.placeFloating).
  allowFloating: boolean;
  // The client has committed since unmaximize(), so the configure that would
  // swallow a move is no longer in flight.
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

  // A placement for a window whose un-maximize is still being answered. The
  // maximize flags flip synchronously on unmaximize(), so a placement can
  // reach here while the client's configure is still in flight, and a
  // move_resize_frame then would be silently dropped. The settle is
  // retargeted instead: it moves the window once the client has committed.
  // Retargeting does not restart the wait, so a burst of relayouts cannot
  // hold the window back. Returns false when the settle is done and the
  // placement should take the ordinary path.
  retarget(window: MetaWindow, target: WorkAreaRect, animate: boolean, allowFloating: boolean): boolean {
    const settle = this.settles.get(window);
    if (!settle) return false;
    // A transition is waiting for this window to arrive: point it at the
    // newest target. (It may have ended or been cancelled meanwhile, in
    // which case the landing falls back to the plain animation.)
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
          target.width, target.height, target.x, target.y,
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

  // Called when a window we did not un-maximize ourselves has just been
  // un-maximized (Super+Down, the titlebar, the maximize policy), before the
  // relayout that re-tiles it. That relayout would otherwise send its move
  // while the client is still answering the un-maximize, where it is dropped
  // (PR-33), or start a size-change animation from a frame that is about to
  // change under it. Opening a settle makes it wait for the commit like our
  // own un-maximizes do.
  //
  // `maximizedRect` is the frame a maximized window has on its monitor. Only
  // a window still showing it has a commit to wait for; one that has already
  // committed (an X11 client can answer inside unmaximize() itself) would
  // otherwise wait out the whole cap for a signal that already came.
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

  // The shell has just prepared its size-change effect for a window (ShellWM
  // `size-change`, which reaches us right after the shell's own handler).
  // For an un-maximize of a tiled window that we did not start ourselves
  // (Super+Down, the title bar, the app's own button), the prepared stretch
  // is abandoned and replaced by the same transition the maximize policy
  // plays: one motion from the maximized frame to the tile (PR-65).
  //
  // The shell's stretch heads for the frame the client restores to, which is
  // the tile only when the layout did not change while the window was
  // maximized. Where it did, the settle's move to the tile at the commit cut
  // the stretch before its first frame, and its cascade, started from the
  // restored frame before the move committed, drew the window off its
  // monitor; an X11 client, which commits inside unmaximize(), got the
  // shell's stretch for a frame and then our transition from the restored
  // frame. Where it did not, the stretch still drew the window's frame past
  // the work area for its first frames: it scales the actor about its buffer
  // corner, shadow margins included, which our transitions correct for
  // (VisualFrame, PR-48). So every such un-maximize is taken over.
  //
  // The stretch is abandoned through the shell's own end of an effect, which
  // for one not yet started destroys its snapshot, thaws the actor and tells
  // Mutter the effect is complete. Both are private shell API, used only when
  // present, and the stretch is pending here (it starts at `size-changed`,
  // once the client commits), so nothing of it has been drawn. The settle
  // opened here makes the relayout's move wait for that commit, and the
  // relayout supplies the transition's target (see LayoutApplier.place).
  private onShellSizeChange(actor: MetaWindowActor, which: unknown, oldFrame: unknown): void {
    const window = actor.get_meta_window();
    if (!window) return;
    // A maximized window is left out of relayouts, so nothing else would end
    // a cascade following its frame (PR-79), which would go on drawing it
    // toward its old tile over the shell's own animation.
    this.transitions.handOverCascade(window);
    const decision = decideUnmaximizeTakeover({
      change: sizeChangeKind(which),
      tiled: this.hooks.isManaged(window) && !this.hooks.floating.isFloating(window) &&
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
      // Maximized (or made fullscreen) again while our un-maximize is still
      // in flight. Nothing else would stop our transition: the relayout that
      // would supersede it skips a kept-maximized window. And the shell's
      // own stretch for this maximize, prepared just before this, starts at
      // the client's next commit, which is the un-maximize still pending:
      // it scales the actor for the tile (2.03 for a half), and the
      // maximize's full-screen buffer then lands under that scale, drawn up
      // to 3630px wide for its 250ms (seen on main too, within ~2ms of the
      // un-maximize). So while that commit is pending, both go, and the
      // window goes back to full screen unanimated. Once it has landed, the
      // shell's stretch starts at the maximize's own commit, and plays.
      const commitPending = this.settles.get(window)?.committed === false;
      this.transitions.cancel(window);
      this.endSettle(window);
      const abandon = commitPending && sizeChangePending(actor);
      if (abandon) endSizeChange(actor);
      this.log.debug(
        "%s maximized again mid un-maximize: own transition cancelled, shell effect %s",
        title, abandon ? "abandoned (un-maximize commit still pending)" : "kept",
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
      title, decision.action === "abandon" ? "animations off" : "transition refused",
    );
  }

  // Covers an un-maximize whose target the relayout has yet to supply with
  // one transition from `from` (the maximized frame) to wherever the window
  // lands. `apply` is the un-maximize itself, or nothing when it is already
  // under way. The transition waits for the window to arrive, so the
  // intermediate restore never shows.
  private startRetileTransition(settle: Settle, from: WorkAreaRect, apply: () => void): boolean {
    const started = this.transitions.start(
      settle.window,
      from,
      null,
      apply,
      { awaitArrival: true, commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS },
    );
    if (started) settle.viaTransition = true;
    return started;
  }

  // Un-maximizes a kept-maximized window for MaximizePolicy, so that the
  // relayout re-tiling it lands through a settle, with one transition from
  // full screen to the tile.
  //
  // The shell's own size-change effect would stretch the window toward the
  // frame the client restores to. That is the tile only when the layout did
  // not change while the window was maximized; when it did (a new window
  // opened over it), the tile landing during the stretch rendered the window
  // oversized for its whole length. So the effect is skipped, and a PR-47
  // transition snapshots the maximized pixels now and animates to wherever
  // the relayout places the window. Its target is not known yet: the
  // relayout this un-maximize triggers supplies it (see LayoutApplier.place).
  //
  // Must be called on its own main-loop turn, outside any relayout, as the
  // maximize policy does.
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
    // With animations off, no animation at all: the shell's stretch
    // heads for the frame the client restores to, and where the tile changed
    // while the window was maximized, the move at the commit cut it short,
    // drawing the window off its monitor (PR-65).
    if (!animationsOn && this.skipShellEffect(settle)) {
      this.log.debug("policy un-maximize for %s: no animation (animations off)", title);
    } else {
      this.log.debug("policy un-maximize for %s: shell effect (%s)", title, fallback);
    }
    unmaximize();
  }

  // Un-maximizes `frame.window` and moves it to `frame` once the client has
  // committed the un-maximize.
  //
  // With animation, the whole change is one PR-47 transition from the
  // maximized frame to the target: the snapshot is taken now, before
  // unmaximize(), and the transition waits for the window to *arrive*, so the
  // intermediate restore never shows. The shell's own size-change effect is
  // skipped for it. That effect would stretch the window toward its
  // pre-maximize frame, which is not where it is going, and the second move
  // would then cut the stretch short (the PR-44 float lurch).
  //
  // A window that spawned maximized gets no animation of ours (the shell's
  // open animation covers it), and the shell's size-change effect is skipped
  // as well. That effect sizes its stretch for the frame the window restores
  // to, not for its tile, so the tile landing during it rendered the window at
  // up to three times its size for the length of the stretch. (The shell's map
  // effect has already run by first-frame, where this is reached, so the skip
  // cannot consume it instead.)
  unmaximize(
    frame: WindowFrame,
    animate: boolean,
    firstPlacement: boolean,
    allowFloating: boolean,
  ): void {
    const window = frame.window;
    // Re-maximized while an earlier settle was open: that one is stale.
    this.endSettle(window);

    const target = truncRect(frame);
    this.log.debug(
      "deferred resize for %s -> %dx%d+%d+%d (was maximized)",
      window.get_title() ?? "unknown",
      target.width, target.height, target.x, target.y,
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
  // releaseSkip), and would eat this window's next close or minimize
  // animation instead.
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
    // The shell's map animation still owns the actor (PR-51).
    if (this.transitions.isMapping(window)) return false;
    if (!this.skipShellEffect(settle)) return false;

    const from = readFrame(window);
    const started = this.transitions.start(
      window,
      from,
      clampToMinSize(window, target),
      unmaximize,
      { awaitArrival: true, commitTimeoutMs: SETTLE_TRANSITION_TIMEOUT_MS },
    );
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

  // Connects the commit listener and the cap.
  //
  // The commit is handled on an idle rather than inside the `size-changed`
  // emission: moving a window from inside one of its own signal emissions is
  // the re-entrancy PR-34 hit with the focus notify, and in measurement the
  // idle costs about a millisecond.
  //
  // Deliberately not lock-gated (see Coordinator's LockGuard suppression):
  // this does not decide *whether* to act on the lock screen, only *when* to
  // apply a target computed before the settle began, so landing mid-lock is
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
    // it. Before that it cannot count as the commit: Mutter can move a window
    // ahead of the client's answer.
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

    // The window may have been closed, released to floating, or dropped from
    // tracking during the settle — re-check before touching it.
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
      this.log.debug(
        "deferred resize for %s did not land by the cap; re-applying without animation",
        title,
      );
      // Not a transition the settle handed off: that one ends on its own
      // timeout, in a forced crossfade. Cancelling it here would drop the
      // snapshot and snap the window into place.
      if (!settle.viaTransition || !this.transitions.isActive(window)) {
        this.transitions.cancel(window);
      }
      window.move_resize_frame(false, target.x, target.y, target.width, target.height);
      this.endSettle(window);
      return;
    }

    // The tile genuinely differs from the restored frame (the layout changed
    // while the window was maximized, or this is a float placement).
    // Marked before the call, not after: a move that only changes position
    // is applied without a round trip to the client, so its position-changed
    // is emitted from inside move_resize_frame, and the check that the move
    // arrived must already be listening for it.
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
        // its monitor (PR-65 (a): 948px wide at x=1920). Land it unanimated.
        this.log.debug(
          "deferred resize for %s lands without animation: size changes, a cascade cannot animate it",
          title,
        );
      } else {
        this.hooks.cascade(window, current, target.x, target.y);
      }
    }
    // At the cap there is no later point to check from, as before PR-43.
    if (reason === "cap") this.endSettle(window);
  }

  // The window has taken the settle's target, as far as its client allows.
  private landed(settle: Settle, current: WorkAreaRect, target: WorkAreaRect, reason: "commit" | "cap"): void {
    const { window } = settle;
    const title = window.get_title() ?? "unknown";
    if (!settle.moved) {
      // Already home: a window we tiled and the user then maximized has the
      // tile as its *pre-maximize* geometry, so unmaximize() restores it
      // right back to this frame on its own. Touching it here is worse than
      // useless: the shell's un-maximize animation has just started, and
      // the cascade's remove_all_transitions would cut it short, turning a
      // smooth un-maximize into a snap.
      this.log.debug(
        "deferred resize skipped for %s (already at tile; %s)",
        title,
        settle.viaTransition ? "our transition animates it" : "the shell's un-maximize animation owns it",
      );
    } else {
      this.log.debug(
        "deferred resize for %s landed (%s%s)",
        title, reason, withinPixel(current, target) ? "" : ", clamped to its minimum size",
      );
    }
    // A transition the settle handed off is waiting for the window to reach
    // the target it was given. Where the client clamped the size, Mutter
    // also shifted the window to keep it on screen, so that target is never
    // reached: point the transition at where the window really is, which
    // starts its crossfade. A transition already animating ignores this.
    if (settle.viaTransition) this.transitions.retarget(window, current);
    this.endSettle(window);
    // Landed allows 1px, and the restored frame can be that far off a tile
    // that changed while the window was maximized (PR-62). After endSettle:
    // a pure move emits position-changed from inside move_resize_frame.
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

  // Withdraws a skipNextEffect request the shell has not consumed. The request
  // applies to the actor's next effect of *any* kind, so one left behind (the
  // shell played no size-change effect for this un-maximize) would silently
  // eat the window's close or minimize animation later.
  private releaseSkip(settle: Settle): void {
    if (settle.skippedActor === null) return;
    withdrawSkip(settle.skippedActor);
    settle.skippedActor = null;
  }

  // Whether the window has taken the settle's target, as far as its client
  // allows. A client with a minimum size larger than the target refuses the
  // rest, and Mutter then also shifts the window to keep it on screen, so
  // once our move is out, a size the minimum explains counts as landed
  // wherever the window sits. Never before the move: a restored frame that
  // merely happens to have that size can be anywhere, and would be left
  // there.
  //
  // On a clamped axis the window must be larger than the target and no
  // larger than its minimum frame size (clampToMinSize converts it from
  // client coordinates); on any other axis it must match the target.
  private hasLanded(settle: Settle, current: WorkAreaRect, target: WorkAreaRect): boolean {
    return matchesTarget(settle.window, current, target, settle.moved);
  }
}
