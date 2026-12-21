// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";
import { animateCascade, animationsEnabled, motionOf, type MotionKind } from "./Animations.js";
import type { FloatingState } from "../model/FloatingState.js";
import { Logger } from "../model/Logger.js";
import type { MetaWindow, MetaWindowActor, WindowFrame, WorkAreaRect } from "../model/types.js";
import { SpawnGuards } from "./SpawnGuard.js";
import { UnmaximizeSettles } from "./UnmaximizeSettle.js";
import { SpawnHold } from "./SpawnHold.js";
import { isSizeChange, rectToString, sameRect, truncRect, withinPixel } from "../model/Rect.js";
import { clampToMaxSize, clampToMinSize, isMaximized, matchesTarget, readFrame } from "./FrameFit.js";
import { work } from "../model/Stats.js";
import { WindowTransitions } from "./WindowTransition.js";

// How long an animateFrom hint stays good: long enough for the relayout it
// was set for (the same turn, or the next idle), short enough that a hint
// stranded by a lock never fires.
const ANIMATE_FROM_TTL_US = 500_000;

// How often the same 1px miss is corrected (see correctPixels).
const MAX_PIXEL_CORRECTIONS = 3;

export interface ApplyOptions {
  skipAnimation?: boolean;
  // How the windows move (PR-80); deliberate unless said otherwise.
  motion?: MotionKind;
}

export interface LayoutApplierHooks {
  floating: FloatingState;
  isManaged: (window: MetaWindow) => boolean;
  // Asks for a relayout; the spawn guard's way of re-applying a tile, so the
  // layout model stays the one authority on where the window goes.
  requestRelayout: () => void;
  // A window under a user grab (drag-move or drag-resize) is the user's to
  // size; the spawn guard must not snap it back.
  isDragging: (window: MetaWindow) => boolean;
  // Whether the layout places the windows where this one is: not with tiling
  // off, where a window stays wherever it is left.
  isLaidOut: (window: MetaWindow) => boolean;
}

export class LayoutApplier {
  private readonly log = new Logger("LayoutApplier");
  // Tracks windows that have already been placed at least once so we can
  // skip the cascade animation for brand-new windows (let the native open
  // animation handle them instead).
  private readonly placedWindows = new Set<MetaWindow>();
  // Owns every in-flight size-change animation. Placements that only move a
  // window never reach it.
  private readonly transitions = new WindowTransitions(() => motionOf(this.motion));
  // How windows move in the placement under way: the relayout's motion, the
  // maximize policy's, or deliberate. Read by every animation that starts
  // meanwhile, including those started from a signal Mutter emits inside it.
  private motion: MotionKind = "deliberate";
  // New windows kept hidden until their client redraws at their tile (PR-54).
  private readonly spawnHold = new SpawnHold({
    atTarget: (window): boolean => this.isAtLastTarget(window),
  });
  // Windows that entered the layout at their first frame and have not been
  // placed yet: the only ones the spawn hold may hide (not windows adopted
  // at enable, which are already on screen).
  private readonly arriving = new Set<MetaWindow>();
  // See revealOnNextPlacement.
  private readonly revealOnPlace = new Set<MetaWindow>();
  // The frame each window was last asked to take, by apply() or
  // placeFloating(). Read to tell whether a window that changed size on its
  // own has drifted from its tile.
  private readonly lastTarget = new Map<MetaWindow, WorkAreaRect>();
  // The last 1px miss each window was sent its target for, and how often
  // (see correctPixels).
  private readonly pixelCorrections = new Map<MetaWindow, { miss: string; sent: number }>();
  // Where a window's next animated placement starts, when that is not where
  // the window is drawn: a focus-mode thumbnail being promoted or released
  // (PR-57) is shown at its own frame and must grow out of its thumbnail.
  // One-shot, and only good for ANIMATE_FROM_TTL_US: a hint left behind
  // (the session locked before the relayout) must not animate a window from
  // a thumbnail long gone.
  private readonly animateFromHints = new Map<MetaWindow, { rect: WorkAreaRect; at: number }>();
  // Watches each window's first placement for its client overriding it.
  private readonly spawnGuards = new SpawnGuards({
    lastTarget: (window): WorkAreaRect | undefined => this.lastTarget.get(window),
    isTiled: (window): boolean =>
      !isMaximized(window) &&
      !this.hooks.floating.isFloating(window) &&
      this.hooks.isManaged(window) &&
      this.hooks.isLaidOut(window),
    isBusy: (window): boolean =>
      this.settles.has(window) || this.transitions.isActive(window) || this.hooks.isDragging(window),
    requestRelayout: (): void => this.hooks.requestRelayout(),
  });

  // Un-maximizes still being answered, and the placements they hold back.
  private readonly settles: UnmaximizeSettles;

  constructor(private readonly hooks: LayoutApplierHooks) {
    this.settles = new UnmaximizeSettles(this.transitions, {
      floating: hooks.floating,
      isManaged: hooks.isManaged,
      isDragging: hooks.isDragging,
      isLaidOut: hooks.isLaidOut,
      isPlaced: (window): boolean => this.placedWindows.has(window),
      cascade: (window, from, x, y): void => this.animateTo(window, from, x, y),
      correctPixels: (window, current, target): void => this.correctPixels(window, current, target),
    });
  }

  apply(frames: WindowFrame[], options?: ApplyOptions): void {
    this.log.debug("apply: %d frames", frames.length);
    const skipAnimation = options?.skipAnimation ?? false;
    const animationsOn = !skipAnimation && animationsEnabled();

    this.withMotion(options?.motion ?? "deliberate", () => {
      for (const frame of frames) {
        if (this.hooks.floating.isFloating(frame.window)) {
          continue;
        }
        const reveal = this.revealOnPlace.delete(frame.window);
        this.place(frame, animationsOn && !reveal && frame.instant !== true, false);
        if (reveal && animationsOn) this.revealAtTile(frame.window);
      }
    });
  }

  // GLib sources armed by the applier and what it owns (PR-67).
  pendingSources(): number {
    return this.settles.pendingSources() + this.spawnGuards.pendingSources() +
      this.transitions.pendingSources() + this.spawnHold.pendingSources();
  }

  // Places a single *floating* window. Floating windows are invisible to
  // apply() by design (nothing in the layout owns their geometry), so this is
  // the one way geometry is written for them: the Coordinator calls it when a
  // window is floated, to centre and size it.
  //
  // Deliberately shares apply()'s per-frame body rather than calling
  // move_resize_frame directly: a window can be maximized at the moment it is
  // floated, and only that path knows to unmaximize first and defer the resize
  // past the client's in-flight configure (PR-33).
  placeFloating(frame: WindowFrame): void {
    const animationsOn = animationsEnabled();
    this.place(frame, animationsOn, true);
  }

  // The per-frame body of apply(). `allowFloating` opts out of the two floating
  // guards — the caller has already decided this floating window should move.
  // What runs here, before the steps, runs for every placement.
  private place(frame: WindowFrame, animate: boolean, allowFloating: boolean): void {
    work.placements += 1;
    const window = frame.window;
    const wanted = truncRect(frame);
    const previous = this.lastTarget.get(window);
    this.lastTarget.set(window, wanted);
    const arriving = !this.placedWindows.has(window) && this.arriving.delete(window);
    const superseding = !!previous && !sameRect(previous, wanted);
    if (superseding) this.spawnGuards.superseded(window, previous);
    // Armed before anything below writes geometry: a pure move emits its
    // position-changed from inside move_resize_frame.
    if (!this.placedWindows.has(window) && !allowFloating && !isMaximized(window)) {
      this.spawnGuards.arm(window);
    }
    if (isMaximized(window)) {
      this.placeMaximized(frame, animate, allowFloating);
      return;
    }

    // An un-maximize is still being answered: its settle takes the
    // placement, unless it is done and this one takes the ordinary path.
    if (this.settles.has(window)) {
      const isFirstPlacement = !this.placedWindows.has(window);
      this.placedWindows.add(window);
      if (this.settles.retarget(window, wanted, animate && !isFirstPlacement, allowFloating)) return;
    }

    const current = readFrame(window);
    const target = wanted;
    const applyGeometry = (): void =>
      window.move_resize_frame(false, target.x, target.y, target.width, target.height);

    if (this.retargetFollowingCascade(window, current, target, animate, applyGeometry)) return;
    if (this.supersedePendingTransition(window, current, target, animate, applyGeometry)) return;
    if (withinPixel(current, frame)) {
      this.placeUnmoved(window, current, target, superseding, applyGeometry);
      return;
    }
    this.move(window, current, target, animate, arriving, applyGeometry);
  }

  private placeMaximized(frame: WindowFrame, animate: boolean, allowFloating: boolean): void {
    // Any transition in flight is superseded by this placement, and its
    // actor is mid-counter-scale: cancel it or the window animates out of
    // its tile under a stale clone. Same below on every path that writes
    // geometry without starting a new transition. (placeUnmoved is
    // deliberately not one of them: a transition still waiting for its
    // commit is handled before it, and one past its commit is animating
    // toward this very frame. It writes only to supersede a request in
    // flight, or to correct a pixel (correctPixels), which may land under a
    // crossfade or cascade still running: a 1px shift, left to ease on.)
    this.transitions.cancel(frame.window);
    // Mark placed even though the resize itself is deferred: once this
    // window's frame does land, it should animate like any other move,
    // not be treated as a fresh first placement. A window that spawns
    // maximized *is* a first placement though — let the native open
    // animation handle it, same as a first placement in move().
    const isFirstPlacement = !this.placedWindows.has(frame.window);
    this.placedWindows.add(frame.window);
    this.settles.unmaximize(
      frame,
      animate && !isFirstPlacement,
      isFirstPlacement,
      allowFloating,
    );
  }

  // A cascade is following this window's frame (PR-79): point it at this
  // target, sent even when it is where the frame is, so that it overrides
  // the request in flight. The ease carries on from where the window is
  // drawn. Not for a size change, which needs a snapshot transition.
  // Returns whether the placement is done.
  private retargetFollowingCascade(
    window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect, animate: boolean, applyGeometry: () => void,
  ): boolean {
    if (!this.transitions.isFollowingCascade(window)) return false;
    if (
      animate &&
      !isSizeChange(current, clampToMinSize(window, target)) &&
      this.transitions.retargetCascade(window, target, applyGeometry)
    ) {
      this.logPlacement(window, current, target, target, "cascade (following its frame)");
      return true;
    }
    if (animate) this.transitions.supersede(window);
    else this.transitions.cancel(window);
    return false;
  }

  // A transition is still waiting for this window's client to commit an
  // earlier target (PR-48). Its snapshot stays where it is and the
  // transition is pointed here instead: anything else would make the
  // window jump, either to a fresh snapshot or (through the cascade) from
  // a hidden actor. Ahead of placeUnmoved on purpose: until the commit,
  // Mutter's frame is still the one the window is leaving, so a target
  // equal to it is a swap straight back, which must still be sent to
  // override the configure in flight. Returns whether the placement is done.
  private supersedePendingTransition(
    window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect, animate: boolean, applyGeometry: () => void,
  ): boolean {
    if (!this.transitions.isPending(window)) return false;
    const reachable = clampToMinSize(window, target);
    if (animate && this.transitions.supersedePending(window, reachable, applyGeometry)) {
      this.logPlacement(window, current, target, reachable, "transition (waiting for its commit)");
      return true;
    }
    this.transitions.cancel(window);
    applyGeometry();
    this.logPlacement(window, current, target, reachable, "none (animations off)");
    return true;
  }

  // The window's frame is already within a pixel of its target.
  // `superseding`: our last request for it was somewhere else.
  private placeUnmoved(
    window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect, superseding: boolean, applyGeometry: () => void,
  ): void {
    // Even if the frame is unchanged, mark the window as placed so that
    // if it later moves we use the cascade animation (not the skip path).
    this.placedWindows.add(window);
    // The frame already matches, but our last request was for somewhere
    // else: Mutter moves a resized window's frame only when the client
    // commits, so that request can still be in flight, and its commit
    // would land the window on the tile it was just asked to leave, for
    // good (a swap and a swap straight back, on a client slower than the
    // transition's commit wait). Send this one anyway, to supersede it.
    // Harmless when there is nothing in flight: the window is already
    // there. No animation: as far as the frame shows, nothing moves.
    if (superseding) {
      applyGeometry();
      this.logPlacement(window, current, target, target, "none (superseding a request in flight)");
    } else {
      // Same target as last time, and the window may still be a pixel off
      // it: Mutter nudges one as a monitor comes back (PR-62).
      this.correctPixels(window, current, target);
    }
  }

  // A real move: a transition for a size change, a cascade otherwise, or no
  // animation at all.
  private move(
    window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect, animate: boolean, arriving: boolean,
    applyGeometry: () => void,
  ): void {
    // Whatever was corrected before is history.
    this.pixelCorrections.delete(window);

    const isFirstPlacement = !this.placedWindows.has(window);
    this.placedWindows.add(window);

    // What the window will actually end up at. A client that has declared a
    // minimum size will refuse anything smaller, so asking for it produces no
    // size change at all — and treating that as a resize means waiting for a
    // commit that never comes, then crossfading a window that never changed.
    // Deciding on the clamped rect instead turns those into what they really
    // are: plain moves, which the cascade animates without a snapshot. The
    // move_resize_frame keeps the unclamped rect: Mutter applies the same
    // limit itself, and the layout keeps asking for the tile it computed.
    const reachable = clampToMinSize(window, target);

    // A size change of any size needs the two-layer transition: the actor
    // cannot be animated across one on its own without showing the wrong
    // pixels at the wrong size for part of the flight (see WindowTransition).
    // A pure move has no such problem — the pixels stay valid — so it keeps
    // the cheaper cascade, which is also what spares the common relayout a
    // snapshot per window.
    const mapping = animate && !isFirstPlacement && this.isMapping(window);
    const animatable = animate && !isFirstPlacement && !mapping;
    const drawn = this.drawnFrame(window, animatable);
    const from = drawn ?? current;
    const sizeChange = isSizeChange(from, reachable);
    if (animatable && sizeChange && this.transitions.start(window, from, reachable, applyGeometry)) {
      this.logPlacement(window, current, target, reachable, drawn ? "transition (from mid-flight)" : "transition");
      return;
    }

    // Animated, a running transition hands over to the cascade and its
    // snapshot fades out under it. Not animated, nothing should fade:
    // cancel it, as before PR-48.
    if (animatable) this.transitions.supersede(window);
    else this.transitions.cancel(window);
    // A first buffer that is not the tile's size stays hidden until the
    // client redraws at the tile (PR-54). Not when the client's maximum size
    // already keeps it at the size it has: no commit would ever end the hold.
    if (arriving && isFirstPlacement && sizeChange && isSizeChange(from, clampToMaxSize(window, reachable))) {
      this.spawnHold.hold(window, animate);
    }
    applyGeometry();

    if (animatable) {
      const path = sizeChange ? "cascade (transition refused)" : "cascade";
      this.logPlacement(window, current, target, reachable, drawn ? `${path} (from mid-flight)` : path);
      // A window the client has still to answer (a resize of a few pixels,
      // below isSizeChange's threshold) is moved by Mutter only at its commit:
      // a translation set now would come on top of the old position, and draw
      // the window a whole tile off its way until then. Its cascade follows
      // the frame instead (PR-79).
      const after = readFrame(window);
      const moved = Math.abs(after.x - target.x) <= 1 && Math.abs(after.y - target.y) <= 1;
      if (moved || !this.followCascade(window, from, target)) this.animateTo(window, from, target.x, target.y);
    } else {
      this.logPlacement(
        window, current, target, reachable,
        isFirstPlacement ? "none (first placement)" : mapping ? "none (mapping)" : "none (animations off)",
      );
    }
  }

  // Whether the shell is still fading the window in. Such a window gets
  // neither animation, exactly like a first placement: it *is* still
  // arriving. A transition would restore a mid-fade opacity for good
  // (PR-51), and the cascade's remove_all_transitions would cut the fade-in
  // short. Checked before either, so a transition already running for this
  // window (which holds the actor at 0 itself) is not mistaken for the
  // shell's.
  private isMapping(window: MetaWindow): boolean {
    if (!this.transitions.isMapping(window)) return false;
    // The only evidence the guard fired: the transition's own skip line is
    // never reached from here, since this check runs first.
    this.log.debug("placing %s without animation: shell map animation in flight", window.get_title() ?? "unknown");
    return true;
  }

  // Where the window is drawn, when that is not its frame: an animation of
  // ours is still running, or a hint says where it is shown. The next
  // animation starts from there, or the window jumps back to its frame for a
  // frame first (PR-48). Read before anything resets the actor. The size
  // counts too: a window caught mid-crossfade is drawn at an in-between size,
  // which only a transition can carry to the target, even when its frame
  // already has that size. Null when the move is not animated. Consumes the
  // hint either way.
  private drawnFrame(window: MetaWindow, animatable: boolean): WorkAreaRect | null {
    const hint = this.animateFromHints.get(window);
    this.animateFromHints.delete(window);
    if (!animatable) return null;
    const hinted = hint && GLib.get_monotonic_time() - hint.at <= ANIMATE_FROM_TTL_US ? hint.rect : null;
    return hinted ?? this.transitions.drawnFrame(window);
  }

  // Debug-only: one line per placement that writes geometry, with the frame
  // the window had, the one asked for, the one its declared minimum allows,
  // and how the change is animated. A window that keeps appearing here with
  // the same `current` across relayouts never reaches its tile (PR-36).
  private logPlacement(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    reachable: WorkAreaRect,
    path: string,
  ): void {
    if (!this.log.debugEnabled) return;
    this.log.debug(
      "place %s (monitor %d): %s -> %s (reachable %s) via %s",
      window.get_title() ?? "unknown",
      window.get_monitor(),
      rectToString(current), rectToString(target), rectToString(reachable), path,
    );
  }

  // Ends a cascade following the window's frame, if any, with a plain ease
  // to the frame: for a grab, which moves the frame itself (PR-79).
  endFollowingAnimation(window: MetaWindow): void {
    this.transitions.handOverCascade(window);
  }

  // The cascade for a window whose frame has not moved yet (see
  // WindowTransitions.followCascade).
  private followCascade(window: MetaWindow, from: WorkAreaRect, target: WorkAreaRect): boolean {
    if (!this.transitions.followCascade(window, from, target)) return false;
    work.cascades += 1;
    return true;
  }

  // Slides the actor from its old position for a change that has *already*
  // been applied via move_resize_frame. `from` must be where the window was
  // drawn immediately before that call: its frame, or wherever a cascade
  // still in flight had it (WindowTransitions.drawnFrame). Only for moves: a
  // size change goes through WindowTransitions instead.
  private animateTo(
    window: MetaWindow,
    from: WorkAreaRect,
    x: number,
    y: number,
  ): void {
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return;

    work.cascades += 1;

    animateCascade(window, actor, from.x, from.y, x, y, motionOf(this.motion));
  }

  // The next placement of `window` puts it at its tile unanimated, and
  // shows it there only once its client has redrawn at the tile, as a new
  // window is (PR-54), then fades it in: a focus-mode window shown again as
  // the mode ends (PR-57c), still at its hidden square frame. One-shot.
  revealOnNextPlacement(window: MetaWindow): void {
    this.revealOnPlace.add(window);
  }

  private revealAtTile(window: MetaWindow): void {
    if (this.isAtLastTarget(window) || !this.spawnHold.hold(window, true)) this.spawnHold.fadeIn(window);
  }

  // Marks a window that has just entered the layout at its first frame, for
  // its first placement (see `arriving`).
  noteArriving(window: MetaWindow): void {
    if (!this.placedWindows.has(window)) this.arriving.add(window);
  }

  // The window is on screen without having been placed, so its first
  // placement animates like any other move.
  noteShown(window: MetaWindow): void {
    this.arriving.delete(window);
    this.placedWindows.add(window);
  }

  // The next animated placement of `window` starts drawn at `rect` (see
  // animateFromHints).
  animateFrom(window: MetaWindow, rect: WorkAreaRect): void {
    this.animateFromHints.set(window, { rect: { ...rect }, at: GLib.get_monotonic_time() });
  }

  // Call when a window is removed so it is treated as a fresh placement if
  // it ever re-appears (e.g. after a workspace change).
  forget(window: MetaWindow): void {
    this.animateFromHints.delete(window);
    this.revealOnPlace.delete(window);
    this.placedWindows.delete(window);
    this.arriving.delete(window);
    this.spawnHold.forget(window);
    this.lastTarget.delete(window);
    this.pixelCorrections.delete(window);
    this.spawnGuards.forget(window);
    this.transitions.cancel(window);
    this.settles.forget(window);
  }

  // Takes over the shell's size-change effects (see UnmaximizeSettles).
  start(): void {
    this.settles.start();
  }

  // Opens a settle for a window just un-maximized elsewhere (see
  // UnmaximizeSettles.awaitCommit).
  awaitUnmaximizeCommit(window: MetaWindow, maximizedRect: WorkAreaRect): void {
    this.settles.awaitCommit(window, maximizedRect);
  }

  // Un-maximizes a kept-maximized window for the maximize policy (see
  // UnmaximizeSettles.unmaximizeForRetile), moving as `motion` or, without
  // one, as the placement under way.
  unmaximizeForRetile(window: MetaWindow, motion?: MotionKind): void {
    this.withMotion(motion ?? this.motion, () => this.settles.unmaximizeForRetile(window));
  }

  // Runs `fn` with what it moves taking `motion`, and the motion before it
  // back after.
  private withMotion(motion: MotionKind, fn: () => void): void {
    const was = this.motion;
    this.motion = motion;
    try {
      fn();
    } finally {
      this.motion = was;
    }
  }

  // Call on extension disable so no settle fires after teardown.
  destroy(): void {
    this.settles.destroy();
    this.placedWindows.clear();
    this.spawnGuards.destroy();
    this.lastTarget.clear();
    this.pixelCorrections.clear();
    this.animateFromHints.clear();
    this.revealOnPlace.clear();
    this.arriving.clear();
    this.spawnHold.destroy();
    this.transitions.destroy();
  }

  // Whether one of our transitions is animating (or waiting to animate) this
  // window.
  isAnimating(window: MetaWindow): boolean {
    return this.transitions.isActive(window);
  }

  // Whether the window is at the tile it was last given, or as close as its
  // client's minimum and maximum sizes let it get.
  private isAtLastTarget(window: MetaWindow): boolean {
    const target = this.lastTarget.get(window);
    return !!target &&
      matchesTarget(window, readFrame(window), clampToMaxSize(window, target), true);
  }

  // Sends `target` to a window that is within withinPixel's tolerance of it but
  // not on it, unanimated. Nothing is sent when the window is as close as its
  // client's minimum and maximum sizes let it get. A client that rounds its
  // own size in a way no hint declares would be asked again on every
  // relayout, so the same miss is only retried MAX_PIXEL_CORRECTIONS times.
  private correctPixels(window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect): void {
    const reachable = clampToMaxSize(window, clampToMinSize(window, target));
    if (sameRect(current, reachable)) {
      this.pixelCorrections.delete(window);
      return;
    }
    const miss = `${rectToString(current)} ${rectToString(target)}`;
    const last = this.pixelCorrections.get(window);
    const sent = last?.miss === miss ? last.sent : 0;
    if (sent >= MAX_PIXEL_CORRECTIONS) return;
    this.pixelCorrections.set(window, { miss, sent: sent + 1 });
    window.move_resize_frame(false, target.x, target.y, target.width, target.height);
    this.logPlacement(window, current, target, reachable, "none (1px correction)");
  }
}
