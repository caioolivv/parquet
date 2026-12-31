// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from "gi://GLib";

import type { FloatingState } from "../model/FloatingState.js";
import { Logger } from "../model/Logger.js";
import { isSizeChange, rectToString, sameRect, truncRect, withinPixel } from "../model/Rect.js";
import { work } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor, WindowFrame, WorkAreaRect } from "../model/types.js";
import { belongsOnScreen } from "../shell/WindowHider.js";
import { animateCascade, animationsEnabled, type MotionKind, motionOf } from "./Animations.js";
import {
  centerInTile,
  clampToMaxSize,
  clampToMinSize,
  isMaximized,
  matchesTarget,
  readFrame,
} from "./FrameFit.js";
import { RefusalShake } from "./RefusalShake.js";
import { SpawnGuards } from "./SpawnGuard.js";
import { SpawnHold } from "./SpawnHold.js";
import { UnmaximizeSettles } from "./UnmaximizeSettle.js";
import { WindowTransitions } from "./WindowTransition.js";

// Turns computed frames into window placements and owns their last targets
// and placement hints. Coordinates transitions, spawn holds and settling
// so asynchronous client redraws can follow the layout.

// How long an animateFrom hint stays good: long enough for the relayout it
// was set for (the same turn, or the next idle), short enough that a hint
// stranded by a lock never fires.
const ANIMATE_FROM_TTL_US = 500_000;

// The first commit wait of a resize drawn from a hint. Its snapshot stands at the
// hint, far from the frame, so a crossfade begun before the commit draws the
// window off it: a client slower than the usual wait is worth waiting for.
const HINTED_COMMIT_TIMEOUT_MS = 300;

// How often the same 1px miss is corrected (see correctPixels).
const MAX_PIXEL_CORRECTIONS = 3;

export interface ApplyOptions {
  skipAnimation?: boolean;
  // How the windows move; deliberate unless said otherwise.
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
  // Windows placed at least once: a brand-new window skips the cascade and
  // gets the shell's own open animation instead.
  private readonly placedWindows = new Set<MetaWindow>();
  // Owns every in-flight size-change animation. Placements that only move a
  // window never reach it.
  private readonly transitions = new WindowTransitions(() => motionOf(this.motion));
  // How windows move in the placement under way: the relayout's motion, the
  // maximize policy's, or deliberate. Read by every animation that starts
  // meanwhile, including those started from a signal Mutter emits inside it.
  private motion: MotionKind = "deliberate";
  // New windows kept hidden until their client redraws at their tile.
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
  // The target each window had when it was hidden in a strip, and the frame it
  // had taken for it: a client that snaps to cells, say. Asked for that
  // target again it commits nothing, so nothing is to be waited for.
  private readonly answered = new Map<MetaWindow, { target: WorkAreaRect; frame: WorkAreaRect }>();
  // Where a window's next animated placement starts when that is not where it
  // is drawn: a focus-mode thumbnail being promoted or released must grow out
  // of its thumbnail. Taken by the next placement whatever its path, and good
  // only for ANIMATE_FROM_TTL_US, so a hint left behind by a lock cannot
  // animate from a thumbnail long gone.
  private readonly animateFromHints = new Map<MetaWindow, { rect: WorkAreaRect; at: number }>();
  private readonly refusalShake = new RefusalShake({
    isMoving: (window): boolean =>
      this.settles.has(window) ||
      this.transitions.isActive(window) ||
      this.transitions.isFollowingCascade(window) ||
      this.hooks.isDragging(window),
    isPlaced: (window): boolean => !this.hooks.floating.isFloating(window) && this.hooks.isLaidOut(window),
  });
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

  // GLib sources armed by the applier and what it owns.
  pendingSources(): number {
    return (
      this.settles.pendingSources() +
      this.spawnGuards.pendingSources() +
      this.transitions.pendingSources() +
      this.spawnHold.pendingSources() +
      this.refusalShake.pendingSources()
    );
  }

  // Places a single *floating* window: apply() skips them, so this is the one
  // way geometry is written for them (the Coordinator calls it when a window is
  // floated). It shares apply()'s per-frame body because a window can be
  // maximized at that moment, and only that path unmaximizes first and defers
  // the resize past the client's in-flight configure. `animate`: not for a
  // placement every frame, as a held shortcut makes.
  placeFloating(frame: WindowFrame, animate = true): void {
    // Animated, a window hidden elsewhere would have its clone drawn over the
    // workspace on screen.
    this.place(frame, animate && animationsEnabled() && belongsOnScreen(frame.window), true);
  }

  // The per-frame body of apply(). `allowFloating` opts out of the two floating
  // guards: the caller has already decided this floating window should move.
  private place(frame: WindowFrame, animate: boolean, allowFloating: boolean): void {
    work.placements += 1;
    const window = frame.window;
    const hinted = this.takeHint(window);
    // A hidden strip window leaving its maximize, or still in it, is left
    // alone: its frame is not one to keep, and asking for it would undo
    // Mutter's restore. A snapshot over it goes, as below.
    if (frame.instant && (isMaximized(window) || this.settles.has(window))) {
      this.transitions.cancel(window);
      return;
    }
    // A float, and a window scattered as tiling goes off, has no tile to be
    // centered in.
    const tiled = !allowFloating && this.hooks.isLaidOut(window);
    const wanted = tiled ? centerInTile(window, frame) : truncRect(frame);
    const previous = this.lastTarget.get(window);
    this.lastTarget.set(window, wanted);
    const arriving = !this.placedWindows.has(window) && this.arriving.delete(window);
    const superseding = !!previous && !sameRect(previous, wanted);
    const unanswered = this.transitions.isPending(window) || this.transitions.isStretched(window);
    if (frame.instant && superseding && !unanswered) {
      this.answered.set(window, { target: previous, frame: wanted });
    }
    this.refusalShake.placed(window, superseding);
    if (superseding) this.spawnGuards.superseded(window, previous);
    // Armed before anything below writes geometry: position-changed is emitted
    // from inside move_resize_frame. See docs/mutter.md, "Window signals".
    if (!this.placedWindows.has(window) && !allowFloating && !isMaximized(window)) {
      this.spawnGuards.arm(window);
    }
    if (isMaximized(window)) {
      this.placeMaximized({ window, ...wanted }, animate, allowFloating);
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
    const grows = hinted && animate && this.placedWindows.has(window) ? hinted : null;
    if (withinPixel(current, wanted)) {
      // A window just hidden in a strip may have a snapshot still fading
      // over its unchanged frame. The snapshot must go with the window.
      if (frame.instant) this.transitions.cancel(window);
      const keep = (): void => this.placeUnmoved(window, current, target, superseding, applyGeometry);
      if (grows && this.growFrom(window, grows, target, keep)) {
        this.logPlacement(window, current, target, target, "transition (from its hint)");
      } else {
        keep();
      }
      return;
    }
    if (
      grows &&
      this.commitsNothing(window, current, target) &&
      this.growFrom(window, grows, target, applyGeometry)
    ) {
      this.logPlacement(window, current, target, current, "transition (from its hint, no commit due)");
      return;
    }
    this.move(window, current, target, hinted, animate, arriving, applyGeometry);
  }

  private placeMaximized(frame: WindowFrame, animate: boolean, allowFloating: boolean): void {
    // A transition in flight is superseded here and its actor is
    // mid-counter-scale: cancel it, or the window animates out of its tile under
    // a stale clone. The same goes for every path that writes geometry without a
    // new transition, except placeUnmoved: it writes only to supersede a request
    // or correct a pixel, which may land under an animation still running.
    this.refusalShake.cancel(frame.window);
    this.transitions.cancel(frame.window);
    // Marked placed even though the resize itself is deferred, so once the
    // frame lands it animates like any other move. A window that spawns
    // maximized *is* a first placement though, and gets the shell's open
    // animation, as in move().
    const isFirstPlacement = !this.placedWindows.has(frame.window);
    this.placedWindows.add(frame.window);
    this.settles.unmaximize(frame, animate && !isFirstPlacement, isFirstPlacement, allowFloating);
  }

  // A cascade is following this window's frame: point it at this target, sent
  // even when it is where the frame is, so that it overrides the request in
  // flight. The ease carries on from where the window is drawn. Not for a size
  // change, which needs a snapshot transition, unless the cascade stretches the
  // window already. Returns whether the placement is done.
  private retargetFollowingCascade(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    animate: boolean,
    applyGeometry: () => void,
  ): boolean {
    if (!this.transitions.isFollowingCascade(window)) return false;
    const reachable = clampToMinSize(window, target);
    const stretched = this.transitions.isStretched(window);
    if (
      animate &&
      (stretched || !isSizeChange(current, reachable)) &&
      this.transitions.retargetCascade(window, stretched ? reachable : target, applyGeometry)
    ) {
      this.logPlacement(window, current, target, target, "cascade (following its frame)");
      return true;
    }
    if (animate) this.transitions.supersede(window);
    else this.transitions.cancel(window);
    return false;
  }

  // A transition is waiting for this window's client to commit an earlier
  // target. Its snapshot stays put and the transition is pointed here, or the
  // window would jump. Ahead of placeUnmoved on purpose: until the commit the
  // frame is the one the window is leaving, so a target equal to it is a swap
  // straight back, which must still override the configure. Returns whether done.
  private supersedePendingTransition(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    animate: boolean,
    applyGeometry: () => void,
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

  // Whether asking `window`, now at `current`, for `target` brings no commit:
  // it answered this target with this frame before, or its declared size
  // limits keep it there.
  private commitsNothing(window: MetaWindow, current: WorkAreaRect, target: WorkAreaRect): boolean {
    const last = this.answered.get(window);
    if (last && sameRect(last.target, target) && withinPixel(current, last.frame)) return true;
    return withinPixel(current, clampToMaxSize(window, clampToMinSize(window, target)));
  }

  // A window drawn at `from` with no resize coming to start its crossfade: a
  // promoted thumbnail that was centered before. It starts at once. False,
  // `apply` not run, when it cannot.
  private growFrom(window: MetaWindow, from: WorkAreaRect, target: WorkAreaRect, apply: () => void): boolean {
    if (this.isMapping(window) || !isSizeChange(from, target)) return false;
    if (!this.transitions.start(window, from, target, apply)) return false;
    this.transitions.retarget(window, target);
    return true;
  }

  // The window's frame is already within a pixel of its target.
  // `superseding`: our last request for it was somewhere else.
  private placeUnmoved(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    superseding: boolean,
    applyGeometry: () => void,
  ): void {
    // Marked placed even though the frame is unchanged, so a later move uses
    // the cascade.
    this.placedWindows.add(window);
    // The frame matches, but our last request was elsewhere and may still be
    // in flight (see docs/mutter.md, "Size and position changes"): its commit
    // would land the window on the tile it was just asked to leave. This one
    // is sent anyway to supersede it, harmless when nothing is in flight. No
    // animation of its own: as far as the frame shows, nothing moves.
    if (superseding) {
      applyGeometry();
      this.logPlacement(window, current, target, target, "none (superseding a request in flight)");
    } else {
      // Same target as last time, and the window may still be a pixel off
      // it (see docs/mutter.md, "Workspaces and monitors").
      this.correctPixels(window, current, target);
    }
  }

  // A real move: a transition for a size change, a cascade otherwise, or no
  // animation at all.
  private move(
    window: MetaWindow,
    current: WorkAreaRect,
    target: WorkAreaRect,
    hinted: WorkAreaRect | null,
    animate: boolean,
    arriving: boolean,
    applyGeometry: () => void,
  ): void {
    this.refusalShake.cancelRunning(window);
    this.pixelCorrections.delete(window);

    const isFirstPlacement = !this.placedWindows.has(window);
    this.placedWindows.add(window);

    // What the window will end up at. A client with a declared minimum refuses
    // anything smaller, so that is no size change: treating it as one would wait
    // for a commit that never comes, then crossfade a window that never changed.
    // move_resize_frame keeps the unclamped rect, as Mutter applies the same
    // limit and the layout keeps asking for its own tile.
    const reachable = clampToMinSize(window, target);

    // A size change of any size needs the two-layer transition: the actor
    // cannot be animated across one on its own without showing the wrong
    // pixels at the wrong size for part of the flight (see WindowTransition).
    // A pure move keeps the cheaper cascade, which spares the common relayout
    // a snapshot per window.
    const mapping = animate && !isFirstPlacement && this.isMapping(window);
    const animatable = animate && !isFirstPlacement && !mapping;
    // Where it is drawn, read before anything below resets the actor.
    const drawn = animatable ? (hinted ?? this.transitions.drawnFrame(window)) : null;
    const from = drawn ?? current;
    // The frame's size counts as well: just after a crossfade has begun the
    // window is still drawn at its old size, which may be this target's, with
    // its frame already at the other.
    const sizeChange = isSizeChange(from, reachable) || isSizeChange(current, reachable);
    const options = hinted
      ? { firstWaitMs: HINTED_COMMIT_TIMEOUT_MS }
      : drawn
        ? { superseded: current }
        : undefined;
    if (animatable && sizeChange && this.transitions.start(window, from, reachable, applyGeometry, options)) {
      this.logPlacement(
        window,
        current,
        target,
        reachable,
        drawn ? "transition (from mid-flight)" : "transition",
      );
      return;
    }

    // Animated, a running transition hands over to the cascade and its
    // snapshot fades out under it. Not animated, nothing should fade: cancel it.
    if (animatable) this.transitions.supersede(window);
    else this.transitions.cancel(window);
    // A first buffer that is not the tile's size stays hidden until the
    // client redraws at the tile. Not when the client's maximum size
    // already keeps it at the size it has: no commit would ever end the hold.
    if (arriving && isFirstPlacement && sizeChange && isSizeChange(from, clampToMaxSize(window, reachable))) {
      this.spawnHold.hold(window, animate);
    }
    applyGeometry();

    if (animatable) {
      const path = sizeChange ? "cascade (transition refused)" : "cascade";
      this.logPlacement(window, current, target, reachable, drawn ? `${path} (from mid-flight)` : path);
      // A window the client has still to answer (a resize of a few pixels,
      // below isSizeChange's threshold) is moved by Mutter only at its commit
      // (see docs/mutter.md, "Size and position changes"): a translation set
      // now would come on top of the old position and draw the window a whole
      // tile off its way until then. Its cascade follows the frame instead.
      const after = readFrame(window);
      const moved = Math.abs(after.x - target.x) <= 1 && Math.abs(after.y - target.y) <= 1;
      if (moved || !this.followCascade(window, from, target))
        this.animateTo(window, from, target.x, target.y);
    } else {
      this.logPlacement(
        window,
        current,
        target,
        reachable,
        isFirstPlacement ? "none (first placement)" : mapping ? "none (mapping)" : "none (animations off)",
      );
    }
  }

  // Whether the shell is still fading the window in. Such a window gets
  // neither animation, like a first placement (see docs/mutter.md, "Animations
  // and effects"). Checked first, so a transition already running for this
  // window, which holds the actor at 0 itself, is not mistaken for the shell's.
  private isMapping(window: MetaWindow): boolean {
    if (!this.transitions.isMapping(window)) return false;
    // The transition's own skip line is never reached, since this runs first.
    this.log.debug(
      "placing %s without animation: shell map animation in flight",
      window.get_title() ?? "unknown",
    );
    return true;
  }

  // The window's animateFrom hint, if still good, consumed.
  private takeHint(window: MetaWindow): WorkAreaRect | null {
    const hint = this.animateFromHints.get(window);
    this.animateFromHints.delete(window);
    return hint && GLib.get_monotonic_time() - hint.at <= ANIMATE_FROM_TTL_US ? hint.rect : null;
  }

  // Debug-only: one line per placement that writes geometry, with the frame
  // the window had, the one asked for, the one its declared minimum allows,
  // and how the change is animated. A window that keeps appearing here with
  // the same `current` across relayouts never reaches its tile.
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
      rectToString(current),
      rectToString(target),
      rectToString(reachable),
      path,
    );
  }

  // Ends a cascade following the window's frame, if any, with a plain ease
  // to the frame: for a grab, which moves the frame itself.
  endFollowingAnimation(window: MetaWindow): void {
    this.refusalShake.cancel(window);
    this.transitions.handOverCascade(window);
  }

  // The cascade for a window whose frame has not moved yet (see
  // WindowTransitions.followCascade).
  private followCascade(window: MetaWindow, from: WorkAreaRect, target: WorkAreaRect): boolean {
    if (!this.transitions.followCascade(window, from, target)) return false;
    work.cascades += 1;
    return true;
  }

  // Slides the actor from its old position for a change already applied via
  // move_resize_frame. `from` is where the window was drawn immediately before
  // that call: its frame, or wherever a cascade still in flight had it
  // (WindowTransitions.drawnFrame). Only for moves: a size change goes through
  // WindowTransitions instead.
  private animateTo(window: MetaWindow, from: WorkAreaRect, x: number, y: number): void {
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return;

    work.cascades += 1;

    animateCascade(window, actor, from.x, from.y, x, y, motionOf(this.motion));
  }

  // The next placement of `window` puts it at its tile unanimated, and
  // shows it there only once its client has redrawn at the tile, as a new
  // window is, then fades it in: a focus-mode window shown again as the mode
  // ends, still at its retained frame. One-shot.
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

  // A window removed is treated as a fresh placement if it re-appears (after
  // a workspace change, say).
  forget(window: MetaWindow): void {
    this.refusalShake.cancel(window);
    this.animateFromHints.delete(window);
    this.answered.delete(window);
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

  // Shakes a window whose change was refused. A dropped window is shaken once
  // the next placement has sent it back to its tile.
  shake(window: MetaWindow, afterDrop = false): void {
    this.refusalShake.shake(window, afterDrop);
  }

  // Ends the shake, of `window` only if one is given.
  cancelShake(window?: MetaWindow): void {
    this.refusalShake.cancel(window);
  }

  // Takes over the shell's size-change effects (see UnmaximizeSettles).
  start(): void {
    this.refusalShake.start();
    this.settles.start();
  }

  // Opens a settle for a window just un-maximized elsewhere (see
  // UnmaximizeSettles.awaitCommit).
  awaitUnmaximizeCommit(window: MetaWindow, maximizedRect: WorkAreaRect): void {
    this.refusalShake.cancel(window);
    this.settles.awaitCommit(window, maximizedRect);
  }

  // Un-maximizes a kept-maximized window for the maximize policy (see
  // UnmaximizeSettles.unmaximizeForRetile), moving as `motion` or, without
  // one, as the placement under way.
  unmaximizeForRetile(window: MetaWindow, motion?: MotionKind): void {
    this.refusalShake.cancel(window);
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

  // So no settle fires after the extension is disabled.
  destroy(): void {
    this.refusalShake.destroy();
    this.settles.destroy();
    this.placedWindows.clear();
    this.spawnGuards.destroy();
    this.lastTarget.clear();
    this.pixelCorrections.clear();
    this.animateFromHints.clear();
    this.answered.clear();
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

  // Where one of our animations has this window drawn, null at its frame.
  drawnFrame(window: MetaWindow): WorkAreaRect | null {
    return this.transitions.drawnFrame(window);
  }

  afterCommit(window: MetaWindow, ready: () => void): (() => void) | null {
    return this.transitions.afterCommit(window, ready);
  }

  // Whether the window is at the tile it was last given, or as close as its
  // client's minimum and maximum sizes let it get.
  private isAtLastTarget(window: MetaWindow): boolean {
    const target = this.lastTarget.get(window);
    return !!target && matchesTarget(window, readFrame(window), clampToMaxSize(window, target), true);
  }

  // Sends `target` to a window that is within withinPixel's tolerance of it but
  // not on it, unanimated. Nothing is sent when the window is as close as its
  // client's minimum and maximum sizes let it get. A client that rounds its
  // own size in a way no hint declares would be asked again on every
  // relayout, so the same miss is retried only MAX_PIXEL_CORRECTIONS times.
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
