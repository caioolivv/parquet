// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import St from "gi://St";
import {
  animateCascade, finishAnimation, meterEase, meteringAnimations, type AnimationContext, type Motion,
} from "./Animations.js";
import { Logger } from "../model/Logger.js";
import { sameRect } from "../model/Rect.js";
import { FrameMeter, work } from "../model/Stats.js";
import { drawnFrame, isIdentity, transformOnto } from "../model/VisualFrame.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "../model/types.js";

// How long to wait for the client to commit the new size before giving up. A
// client that never commits — it refused the resize, it is already at its
// minimum size, or it is wedged — must not leave its window stuck behind a
// snapshot for longer than necessary, because it is hidden for the whole wait.
//
// Measured in a nested session, clients that do respond commit within 8-35ms of
// move_resize_frame, so this is roughly 3x the observed worst case rather than
// the arbitrary 200ms it started as (borrowed from the unmaximize settle).
const COMMIT_TIMEOUT_MS = 100;

// A relayout can touch every window on a monitor at once — a spawn burst, a
// monitor hot-plug merge — and each transition costs a GPU snapshot. Past this
// many in flight, callers fall back to the plain cascade.
const MAX_CONCURRENT = 8;

// How long, as a multiple of the commit wait, a transition that keeps being
// retargeted before its commit may keep the window hidden behind its
// snapshot (PR-48). Each retarget sends the client another configure, and a
// slow client acks them one by one (Firefox takes 40-120ms per commit in a
// real session), so the newest target can take several commits to arrive.
// The snapshot is a still image of the window, so the cap bounds how long
// its content can look frozen. A client that never lands within 8px of the
// target (size increments: terminals snap to whole cells) is held for the
// whole cap, up to 400ms, before the crossfade runs from where it did land.
const RETARGET_CAP_FACTOR = 4;

// How long a superseded transition's snapshot takes to fade out. It is cut
// short mid-crossfade, already partly transparent, so a short fade is enough
// to keep it from vanishing in a single frame (PR-48).
const RETIRE_FADE_MS = 100;

// Past this ratio between the two areas, the crossfade stops showing the
// layer it would have to magnify. Either layer is stretched from one size to
// the other; for a small change that is the shell's own un-maximize stretch,
// but a window growing from a 500px tile, or a focus-mode thumbnail, to the
// centred frame (three to seven times) shows its old pixels blown up and
// blurred for most of the animation, and shrinking back shows the new ones
// the same way. Ordinary tiling stays under it (a split or a merge halves or
// doubles a tile's area), so its crossfade is unchanged. Over the ratio, a
// growing window's snapshot fades out within its motion's
// growingFadeShare of the animation, while it is still near its own size,
// and a shrinking window's snapshot stays opaque over it until the last
// SHRINKING_FADE_SHARE, by when the window under it is near its own size.
// The window itself stays opaque throughout: the two layers always cover
// the same rect, so fading both would let what is behind them show through
// mid-crossfade, a dip in the window's opacity as it settles.
const LARGE_AREA_RATIO = 2.5;
const SHRINKING_FADE_SHARE = 0.2;

// Minimum size delta, per axis, that counts as the client having committed the
// resize. Matches isSizeChange's threshold for taking this path at all.
const SIZE_LANDED_EPSILON_PX = 8;

// What let the crossfade start, for logging: a scale of (1.00, 1.00) against a
// "position-changed" trigger would mean the size never landed.
type CommitTrigger = "size-changed" | "position-changed" | "timeout" | "retarget";

export interface TransitionOptions {
  // Start the crossfade only once the window has reached `target`, not on the
  // first size change. For a geometry change that takes more than one commit:
  // un-maximizing first restores the window to its pre-maximize frame (a size
  // change of its own) and only then can it be moved to the target (PR-43).
  awaitArrival?: boolean;
  // Overrides COMMIT_TIMEOUT_MS, for the same reason: two commits, plus the
  // idle between them, take longer than one.
  commitTimeoutMs?: number;
}

interface Transition {
  window: MetaWindow;
  actor: MetaWindowActor;
  clone: St.Widget;
  from: WorkAreaRect;
  // What we asked for. A client that refuses the resize never produces a size
  // delta, so "the frame matches what we requested" is the other way to know
  // the geometry has landed. Null while the caller does not know it yet (see
  // retarget); a transition with no target cannot arrive.
  target: WorkAreaRect | null;
  // See TransitionOptions.awaitArrival.
  awaitArrival: boolean;
  // Restored on every exit path: an actor left at 0 is an invisible window.
  originalOpacity: number;
  sizeChangedId: number;
  positionChangedId: number;
  actorDestroyId: number;
  timeoutId: number | null;
  // The commit wait, and when it began (ms, monotonic): a retarget restarts
  // the wait, but never past RETARGET_CAP_FACTOR times its length from the
  // start, so a run of retargets cannot keep the window hidden behind its
  // snapshot.
  timeoutMs: number;
  startedAt: number;
  // What painting the snapshot took (PR-68).
  snapshotUs: number;
  // Given a newer target while still waiting for its commit (see
  // supersedePending).
  retargeted: boolean;
  // True once the crossfade has started, so a second commit signal (or the
  // timeout racing it) cannot restart the animation.
  animating: boolean;
  // How it moves, decided when it began (PR-80).
  motion: Motion;
}

// A cascade that follows its window's frame (PR-79). A "pure move" between
// tiles a few pixels apart in size is still a resize to Mutter, which moves
// the frame, and the actor with it, only when the client commits. A cascade's
// translation is relative to the actor, so one set before the commit is added
// to the old position, and the window is drawn a tile past where it is going
// until then. Waiting for the commit before animating would cost the client's
// whole reply time (Firefox takes 40-120ms). Instead the ease starts at once,
// on where the window is *drawn*, and at every frame the translation is
// worked out again against wherever Mutter has the frame: still at the old
// tile, at the new one, or at a superseded target the client acked first.
interface FollowedCascade {
  window: MetaWindow;
  actor: MetaWindowActor;
  // Where the ease started, drawn, and where it ends: what was asked of Mutter.
  from: { x: number; y: number };
  target: WorkAreaRect;
  // The frame sizes the cascade expects: the frame's when it started, and
  // every target's. A frame at none of them was changed by something else (a
  // maximize, a resize drag), which the cascade must not draw over.
  sizes: Array<{ width: number; height: number }>;
  // Null once the ease has run its course and the window, drawn at `target`,
  // waits for its frame to get there.
  timeline: Clutter.Timeline | null;
  sizeChangedId: number;
  positionChangedId: number;
  actorDestroyId: number;
  // The wait for the frame once the ease is over.
  timeoutId: number | null;
  // When the cascade began (ms, monotonic): the wait for the frame ends
  // RETARGET_CAP_FACTOR x COMMIT_TIMEOUT_MS after it, as a transition's does.
  startedAt: number;
  meter: FrameMeter | null;
  // How it moves, decided when it began (PR-80).
  motion: Motion;
}

// Animates a window from one geometry to another the way GNOME Shell animates
// its own size changes (windowManager.js `_prepareAnimationInfo` /
// `_sizeChangedWindow`): by crossfading two counter-scaling layers.
//
// The reason it takes two layers is that one is never enough. A window actor
// shows either the old pixels or the new ones, and the swap between them
// happens whenever the client feels like committing — so animating a single
// actor across a size change always shows the wrong pixels at the wrong size
// for part of the transition. Scaling the actor before the commit stretches
// old content by the new ratio; scaling it after means the geometry has
// already jumped. Both were tried, and both flashed.
//
// So: snapshot the old pixels into a clone, hide the real window, apply the
// geometry, and once the client commits, counter-scale the two layers so they
// are superimposed and ease them apart — clone fading out toward the new rect,
// real window scaling up from the old one. Correct at both ends; the stretch
// in between is the same one GNOME's own un-maximize shows.
export class WindowTransitions {
  private readonly log = new Logger("WindowTransition");
  // The motion of a window starting to move now: what its owner is placing
  // with, which a transition or cascade keeps for its whole run.
  private readonly motion: () => Motion;
  private readonly active = new Map<MetaWindow, Transition>();
  // Snapshots of superseded transitions, fading out (see retire).
  private readonly retiring = new Set<St.Widget>();
  // Cascades following their window's frame (see FollowedCascade).
  private readonly cascades = new Map<MetaWindow, FollowedCascade>();

  constructor(motion: () => Motion) {
    this.motion = motion;
  }

  get count(): number {
    return this.active.size;
  }

  // Commit timeouts armed (PR-67).
  pendingSources(): number {
    let armed = 0;
    for (const t of this.active.values()) if (t.timeoutId !== null) armed += 1;
    for (const c of this.cascades.values()) armed += (c.timeoutId !== null ? 1 : 0) + (c.timeline !== null ? 1 : 0);
    return armed;
  }

  // Whether a transition is in flight for this window, holding its actor.
  isActive(window: MetaWindow): boolean {
    return this.active.has(window);
  }

  // Whether a transition is still waiting for its client to commit: the real
  // window is hidden, and its snapshot stands where it was.
  isPending(window: MetaWindow): boolean {
    const transition = this.active.get(window);
    return transition !== undefined && !transition.animating;
  }

  // Where the window is drawn right now, when an animation of ours has it
  // somewhere other than its frame; null when it is drawn at its frame (or
  // the actor's transform is not ours to read). A placement that supersedes
  // an animation starts the next one from here, not from the frame: starting
  // from the frame is the jump PR-48 was about, the window leaping back from
  // mid-flight to where it was before easing on.
  //
  // While a transition waits for its commit, what is seen is the snapshot,
  // standing at `from`. Once it crossfades, the real window is the layer
  // coming in, so its transform is the one read. Without a transition, only
  // a translation can be ours (the cascade's); a scale belongs to the shell's
  // own animations, which we do not take over.
  drawnFrame(window: MetaWindow): WorkAreaRect | null {
    const transition = this.active.get(window);
    if (transition && !transition.animating) return copyRect(transition.from);
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || actor.is_destroyed()) return null;
    const t = {
      translationX: actor.translation_x,
      translationY: actor.translation_y,
      scaleX: actor.scale_x,
      scaleY: actor.scale_y,
    };
    if (isIdentity(t)) return null;
    if (!transition && !isIdentity({ ...t, translationX: 0, translationY: 0 })) return null;
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    return drawnFrame(copyRect(frame), copyRect(buffer), t);
  }

  // Points a transition still waiting for its commit at a new target and
  // applies it. Returns false, doing nothing, when there is no such
  // transition.
  //
  // The snapshot stays where it is, so nothing moves on screen until the
  // client commits the *new* target, which is then animated to from the
  // snapshot like any other. Restarting instead would re-snapshot the hidden
  // window at its frame, which Mutter does not move until the commit.
  //
  // Only arrival at the new target counts from here on: the client may
  // still commit the superseded one first (PR-50 saw Firefox commit an older
  // target after a newer one), and crossfading to that would land the window
  // on a tile it is about to leave. The commit wait restarts, since the new
  // target was only just sent, but within a cap from the first start. The
  // geometry is applied even when it equals the window's frame: a swap
  // straight back must still override the configure in flight.
  supersedePending(window: MetaWindow, target: WorkAreaRect, applyGeometry: () => void): boolean {
    const transition = this.active.get(window);
    if (!transition || transition.animating) return false;
    // A relayout that asks for the target already in flight (another
    // window's change, a focus change) has nothing to add: sending it again
    // would only queue one more configure for a client that is already slow.
    if (transition.target !== null && sameRect(transition.target, target)) return true;
    transition.target = copyRect(target);
    transition.awaitArrival = true;
    transition.retargeted = true;
    this.rearmWithinCap(window, transition);
    applyGeometry();
    return true;
  }

  // Restarts a retargeted transition's commit wait, but never past
  // RETARGET_CAP_FACTOR x the wait from its start.
  private rearmWithinCap(window: MetaWindow, transition: Transition): void {
    const elapsed = GLib.get_monotonic_time() / 1000 - transition.startedAt;
    const left = RETARGET_CAP_FACTOR * transition.timeoutMs - elapsed;
    this.armTimeout(window, transition, Math.max(1, Math.min(transition.timeoutMs, left)));
  }

  // Ends a window's transition for a placement that takes over from it. Like
  // cancel(), except that a snapshot already crossfading fades out instead of
  // vanishing in one frame. The caller reads drawnFrame() first: this resets
  // the actor.
  supersede(window: MetaWindow): void {
    // Handed to a plain ease, from where it is drawn: the placement that
    // supersedes it starts from there.
    this.handOverCascade(window);
    const transition = this.active.get(window);
    if (!transition) return;
    this.finish(transition, { restoreActor: true, retireClone: transition.animating });
  }

  // Whether the shell's window-open (map) animation still owns this window's
  // opacity, in which case nothing here may touch the actor.
  //
  // windowManager.js `_mapWindow` sets the actor to opacity 0, then `await`s
  // `_waitForOverviewToHide()` before easing it to 255 over 150ms. So a
  // mapping actor is either mid-ease (an opacity transition is running) or
  // still waiting for it to start (opacity 0, no transition). The wait is at
  // least one microtask even with the overview closed, and lasts for the
  // whole close animation when a window maps while the overview is closing
  // (launching an app from it). With the overview fully open the shell does
  // not animate at all. A transition started in either state samples that
  // opacity as the value to restore, and restores it *after* the shell's own
  // `_mapWindowDone` has set 255, leaving the window translucent or invisible
  // for good (PR-51). Our own geometry transitions also run `finish()`'s
  // remove_all_transitions, which cuts the fade-in short.
  //
  // Opacity is not all the map animation owns. For a NORMAL window (the only
  // type this extension tiles) `_mapWindow` also sets the pivot to (0.5, 1.0)
  // and the scale to (0.01, 0.05), unless reduced motion is on, and eases the
  // scale back to 1. `_mapWindowDone` then resets the pivot, scale *and*
  // translation. So the cascade cannot run here either: its translation would
  // be wiped mid-slide, and its own remove_all_transitions would end the
  // map animation early. (DIALOG windows get a 100ms variant, but transient
  // dialogs are never tiled since PR-40.) Opacity is still the right test: it
  // is set to 0 on every NORMAL map, with or without reduced motion.
  //
  // Opacity only, deliberately. Our own crossfade eases scale, so a scale
  // test would match it, and our own hide is excluded explicitly: start()
  // holds an actor at 0 until the client commits, and a superseding relayout
  // in that window must still be able to cancel and restart.
  isMapping(window: MetaWindow): boolean {
    if (this.active.has(window)) return false;
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return false;
    return actor.get_transition("opacity") != null || actor.opacity === 0;
  }

  // Runs `applyGeometry` (the real move_resize_frame) behind an animation from
  // `from` to wherever the window actually lands. Returns false without
  // applying anything if the transition cannot be set up, in which case the
  // caller should apply the geometry itself and animate however it likes.
  start(
    window: MetaWindow,
    from: WorkAreaRect,
    target: WorkAreaRect | null,
    applyGeometry: () => void,
    options?: TransitionOptions,
  ): boolean {
    if (this.active.size >= MAX_CONCURRENT && !this.active.has(window)) {
      return false;
    }

    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor) return false;

    // The opacity we would restore is the shell's, mid-animation. LayoutApplier
    // checks this before calling, so this is the backstop for any other caller.
    if (this.isMapping(window)) {
      this.log.debug(
        "map animation in flight for %s; skipping transition",
        window.get_title() ?? "unknown",
      );
      return false;
    }

    // A transition already running for this window is stale the moment a new
    // target arrives: end it (restoring the actor) before snapshotting, or
    // the snapshot would capture a half-faded frame. Its own snapshot, if it
    // was crossfading, fades out rather than vanishing. The caller passes
    // `from` as where the window was drawn (drawnFrame), so the new snapshot
    // takes over at that spot rather than at the frame (PR-48); the snapshot
    // itself is unscaled whatever the actor's transform, since
    // paint_to_content paints the actor's own content.
    this.supersede(window);

    const shot = this.snapshot(window, actor, from);
    if (!shot) return false;
    const { clone } = shot;

    const transition: Transition = {
      window,
      actor,
      clone,
      from: copyRect(from),
      target: target ? copyRect(target) : null,
      awaitArrival: options?.awaitArrival ?? false,
      motion: this.motion(),
      originalOpacity: actor.opacity,
      sizeChangedId: 0,
      positionChangedId: 0,
      actorDestroyId: 0,
      timeoutId: null,
      timeoutMs: options?.commitTimeoutMs ?? COMMIT_TIMEOUT_MS,
      startedAt: GLib.get_monotonic_time() / 1000,
      snapshotUs: shot.us,
      retargeted: false,
      animating: false,
    };
    this.hideUntilCommit(window, transition);

    this.active.set(window, transition);
    work.transitions += 1;
    applyGeometry();
    return true;
  }

  // Listens for what ends the wait: the frame's size and position signals,
  // the commit timeout, and the actor's destroy.
  private hideUntilCommit(window: MetaWindow, transition: Transition): void {
    const { actor } = transition;
    // Hide the real window until it has committed. The clone is already
    // parented over its old footprint, so there is nothing to see change.
    //
    // The shell freezes the actor here instead. freeze()/thaw() is refcounted
    // and a missed thaw leaves a window actor permanently frozen, which is a
    // worse failure than anything opacity can do to us.
    actor.opacity = 0;

    transition.actorDestroyId = actor.connect("destroy", () => {
      // The window went away mid-transition. Drop the clone and the handlers;
      // there is no actor left to restore.
      const live = this.active.get(window);
      if (live) {
        live.actorDestroyId = 0;
        this.finish(live, { restoreActor: false });
      }
    });

    const onCommit = (trigger: CommitTrigger) => (): void =>
      this.beginCrossfade(window, trigger, false);
    transition.sizeChangedId = window.connect("size-changed", onCommit("size-changed"));
    transition.positionChangedId = window.connect("position-changed", onCommit("position-changed"));
    this.armTimeout(window, transition, transition.timeoutMs);
  }

  // (Re)arms the commit wait: when it runs out, the crossfade starts from
  // wherever the window is, committed or not.
  private armTimeout(window: MetaWindow, transition: Transition, ms: number): void {
    if (transition.timeoutId !== null) GLib.source_remove(transition.timeoutId);
    transition.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      // Only the live transition's own source: a superseded one was removed.
      if (this.active.get(window) === transition) {
        transition.timeoutId = null;
        this.log.debug(
          "commit timeout for %s; animating from last known geometry",
          window.get_title() ?? "unknown",
        );
        this.beginCrossfade(window, "timeout", true);
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  // Gives a transition that has not started its crossfade a new target, for a
  // caller that learned where the window is going only after start(). The
  // window may already be there (an un-maximize that restored it straight to
  // its tile), so arrival is checked at once: no later signal would report it.
  retarget(window: MetaWindow, target: WorkAreaRect): void {
    const transition = this.active.get(window);
    if (!transition || transition.animating) return;
    transition.target = copyRect(target);
    const live = window.get_frame_rect();
    if (this.geometryLanded(transition, copyRect(live))) {
      this.beginCrossfade(window, "retarget", false);
    }
  }

  // Restores the window and tears down its transition without finishing the
  // animation. Safe to call for a window with nothing in flight.
  cancel(window: MetaWindow): void {
    this.dropCascade(window, true);
    const transition = this.active.get(window);
    if (!transition) return;
    this.finish(transition, { restoreActor: true });
  }

  destroy(): void {
    for (const window of [...this.cascades.keys()]) this.dropCascade(window, true);
    for (const transition of [...this.active.values()]) {
      this.finish(transition, { restoreActor: true });
    }
    this.active.clear();
    for (const clone of [...this.retiring]) {
      // Deleted first, so the fade's onStopped, fired by the destroy, finds
      // nothing left to do.
      this.retiring.delete(clone);
      clone.destroy();
    }
  }

  // Whether a cascade is following this window's frame.
  isFollowingCascade(window: MetaWindow): boolean {
    return this.cascades.has(window);
  }

  // Eases the window from `from`, where it is drawn, to `target`, which was
  // just asked of Mutter, drawing it on that path whatever its frame does
  // meanwhile. False, doing nothing, when there is no actor to move.
  followCascade(window: MetaWindow, from: WorkAreaRect, target: WorkAreaRect): boolean {
    const actor = window.get_compositor_private() as MetaWindowActor | null;
    if (!actor || actor.is_destroyed()) return false;
    this.dropCascade(window, false);
    // The translation a cascade in flight had reached is what draws the window
    // at `from`, and is replaced at once below; only its ease goes.
    actor.remove_all_transitions();
    actor.scale_x = 1.0;
    actor.scale_y = 1.0;
    const start = window.get_frame_rect();
    const c: FollowedCascade = {
      window,
      actor,
      from: { x: from.x, y: from.y },
      target: copyRect(target),
      sizes: [{ width: target.width, height: target.height }],
      timeline: null,
      sizeChangedId: 0,
      positionChangedId: 0,
      actorDestroyId: 0,
      timeoutId: null,
      startedAt: GLib.get_monotonic_time() / 1000,
      meter: null,
      motion: this.motion(),
    };
    c.sizes.push({ width: start.width, height: start.height });
    c.actorDestroyId = actor.connect("destroy", () => {
      c.actorDestroyId = 0;
      this.dropCascade(window, false);
    });
    // The frame moves at the commit, between two frames of the ease: the
    // window is redrawn where it should be before that paint, not after it.
    c.sizeChangedId = window.connect("size-changed", () => this.followFrame(c));
    c.positionChangedId = window.connect("position-changed", () => this.followFrame(c));
    this.cascades.set(window, c);
    this.runCascade(c, c.from);
    return true;
  }

  // Points a following cascade at a new target and sends it, even when it is
  // the window's frame: a move straight back must still override the
  // configure in flight. The ease starts again from where the window is drawn.
  // False, doing nothing, when no cascade follows the window.
  retargetCascade(window: MetaWindow, target: WorkAreaRect, applyGeometry: () => void): boolean {
    const c = this.cascades.get(window);
    if (!c) return false;
    // A relayout asking for the target already in flight has nothing to add.
    if (sameRect(c.target, target)) return true;
    const drawn = this.cascadeDrawn(c);
    c.target = copyRect(target);
    c.sizes.push({ width: target.width, height: target.height });
    applyGeometry();
    if (drawn) {
      // A new animation, counted as followCascade's first one is (PR-67).
      work.cascades += 1;
      this.runCascade(c, drawn);
    } else {
      this.dropCascade(window, true);
    }
    return true;
  }

  // Where a following cascade has the window drawn: where the ease has it,
  // or its target once the ease is over. Not the frame plus the translation:
  // called from a frame signal, the translation is still the one worked out
  // against the frame before, and the sum is off by however far the frame
  // has just moved, a spot that was never painted.
  private cascadeDrawn(c: FollowedCascade): { x: number; y: number } | null {
    if (c.actor.is_destroyed()) return null;
    if (c.timeline === null) return { x: c.target.x, y: c.target.y };
    const p = c.timeline.get_progress();
    return { x: c.from.x + (c.target.x - c.from.x) * p, y: c.from.y + (c.target.y - c.from.y) * p };
  }

  // (Re)starts the ease from `from`.
  private runCascade(c: FollowedCascade, from: { x: number; y: number }): void {
    this.stopCascadeClock(c);
    c.from = { x: from.x, y: from.y };
    c.meter = meteringAnimations() ? new FrameMeter(GLib.get_monotonic_time()) : null;
    const timeline = new Clutter.Timeline({ actor: c.actor, duration: c.motion.ms });
    timeline.set_progress_mode(c.motion.mode);
    c.timeline = timeline;
    timeline.connect("new-frame", () => {
      if (c.timeline !== timeline) return;
      c.meter?.tick(GLib.get_monotonic_time());
      this.followFrame(c);
    });
    timeline.connect("completed", () => {
      if (c.timeline === timeline) this.cascadeEased(c);
    });
    // At progress 0: drawn at `from` from the next paint on, frame moved or not.
    this.followFrame(c);
    timeline.start();
  }

  // Draws the window where the ease has it, against its frame as it is now.
  private followFrame(c: FollowedCascade): void {
    if (this.cascades.get(c.window) !== c) return;
    const frame = c.window.get_frame_rect();
    if (c.actor.is_destroyed()) {
      this.dropCascade(c.window, true);
      return;
    }
    if (!c.sizes.some((size) =>
      Math.abs(frame.width - size.width) <= SIZE_LANDED_EPSILON_PX &&
      Math.abs(frame.height - size.height) <= SIZE_LANDED_EPSILON_PX)) {
      // Something else resized the window (a backstop: the shell's maximize
      // and a grab hand it over themselves).
      this.handOverCascade(c.window);
      return;
    }
    // The ease is over and the window drawn at its target: done once the
    // frame is there too.
    if (c.timeline === null && this.atTarget(c, frame)) {
      this.dropCascade(c.window, true);
      return;
    }
    const drawn = this.cascadeDrawn(c);
    if (!drawn) return;
    c.actor.translation_x = drawn.x - frame.x;
    c.actor.translation_y = drawn.y - frame.y;
  }

  private atTarget(c: FollowedCascade, frame: { x: number; y: number }): boolean {
    return Math.abs(frame.x - c.target.x) <= 1 && Math.abs(frame.y - c.target.y) <= 1;
  }

  // The ease has run its course. The window stays drawn at its target until
  // its frame gets there, within the same cap as a transition's commit wait
  // (400ms from the start): a slow client (Firefox under power-saver commits
  // past 100ms) lands where the window is already drawn. Past the cap, it
  // eases from there to wherever the frame is (a client that refused the
  // move), and a commit later still lands with a jump.
  private cascadeEased(c: FollowedCascade): void {
    c.timeline = null;
    if (c.meter) {
      finishAnimation(
        c.window,
        { kind: "cascade", waitMs: null, trigger: null, snapshotUs: null },
        c.meter.summary(GLib.get_monotonic_time()),
      );
      c.meter = null;
    }
    this.followFrame(c);
    if (this.cascades.get(c.window) !== c) return;
    const elapsed = GLib.get_monotonic_time() / 1000 - c.startedAt;
    const wait = Math.max(1, RETARGET_CAP_FACTOR * COMMIT_TIMEOUT_MS - elapsed);
    c.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
      if (this.cascades.get(c.window) === c) {
        c.timeoutId = null;
        this.log.debug(
          "cascade: %s never reached its target; easing it to its frame",
          c.window.get_title() ?? "unknown",
        );
        this.handOverCascade(c.window);
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  // Ends a following cascade with a plain ease from where the window is drawn
  // to its frame, which is what a cascade in flight was before PR-79: what
  // comes next (a snapshot transition, an unanimated placement, the shell's
  // own maximize animation, a grab) knows how to take over from that. Safe to
  // call for a window with no cascade.
  handOverCascade(window: MetaWindow): void {
    const c = this.cascades.get(window);
    if (!c) return;
    const drawn = this.cascadeDrawn(c);
    const frame = window.get_frame_rect();
    this.dropCascade(window, true);
    if (drawn) animateCascade(window, c.actor, drawn.x, drawn.y, frame.x, frame.y, this.motion());
  }

  private stopCascadeClock(c: FollowedCascade): void {
    if (c.timeline !== null) {
      const timeline = c.timeline;
      c.timeline = null;
      timeline.stop();
    }
    if (c.timeoutId !== null) {
      GLib.source_remove(c.timeoutId);
      c.timeoutId = null;
    }
  }

  // Ends a window's following cascade, if any. `restoreActor` puts the actor
  // back at its frame.
  private dropCascade(window: MetaWindow, restoreActor: boolean): void {
    const c = this.cascades.get(window);
    if (!c) return;
    this.cascades.delete(window);
    this.stopCascadeClock(c);
    window.disconnect(c.sizeChangedId);
    window.disconnect(c.positionChangedId);
    const { actor } = c;
    if (actor.is_destroyed()) return;
    if (c.actorDestroyId !== 0) actor.disconnect(c.actorDestroyId);
    if (!restoreActor) return;
    actor.translation_x = 0;
    actor.translation_y = 0;
  }

  // Lets a superseded transition's snapshot fade out where it is. It was
  // crossfading toward a target that is no longer the window's, so its
  // movement stops: carried on, a reversal would send it the wrong way while
  // the window heads the right one. Only its opacity eases, from wherever the
  // crossfade had it. Torn down by destroy() if the extension goes first.
  private retire(clone: St.Widget): void {
    clone.remove_all_transitions();
    // Renamed so a frame trace does not take it for the window's current
    // snapshot, which carries the same name while both are on screen.
    clone.name = (clone.name ?? "").replace(/^parquet-clone:/, "parquet-clone-retiring:");
    this.retiring.add(clone);
    // Its parent can go first (a workspace's window group, say), taking it.
    clone.connect("destroy", () => this.retiring.delete(clone));
    clone.ease({
      opacity: 0,
      duration: RETIRE_FADE_MS,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => {
        if (this.retiring.delete(clone)) clone.destroy();
      },
    });
  }

  // Builds the clone of the window's current pixels and parents it over the
  // window's own footprint. Parented immediately, unlike the shell's (which can
  // wait because freeze() keeps the real actor painting): with the actor hidden
  // by opacity instead, anything later would leave a hole until the commit.
  private snapshot(
    window: MetaWindow,
    actor: MetaWindowActor,
    from: WorkAreaRect,
  ): { clone: St.Widget; us: number } | null {
    let content: Clutter.Content | null;
    const startedUs = GLib.get_monotonic_time();
    try {
      // get_frame_rect() already returns the Mtk.Rectangle this wants, so the
      // clip needs no construction. paint_to_content is throws=1 in the GIR,
      // which the shell does not guard; we do, since a failure here only means
      // falling back to the plain cascade.
      content = actor.paint_to_content(window.get_frame_rect());
    } catch (error) {
      this.log.debug("paint_to_content failed for %s: %s", window.get_title() ?? "unknown", String(error));
      return null;
    }
    if (!content) return null;
    const us = GLib.get_monotonic_time() - startedUs;
    work.snapshots += 1;
    work.snapshotUs += us;

    // Named after its window so a frame trace can tell whose stand-in it is
    // (test-session.sh trace, PR-48).
    const clone = new St.Widget({ reactive: false, content, name: `parquet-clone:${window.get_id()}` });
    // Composite the clone as one flat image so the opacity fade does not
    // dissolve its parts separately.
    clone.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
    clone.set_position(from.x, from.y);
    clone.set_size(from.width, from.height);

    // Directly above this window's own actor, in whatever group that actor
    // currently lives in — not Main.uiGroup, where the shell puts its clone.
    // uiGroup sits above every window, which is invisible when one window
    // animates alone (the shell's case) but not when a relayout animates
    // several: each clone would paint over windows stacked above its own
    // actor, and the focused window appears to sink beneath its neighbours.
    //
    // Asking the actor for its parent rather than assuming global.window_group
    // matters during a workspace switch, when the shell reparents window
    // actors into per-workspace groups: stacking against the wrong parent is a
    // Clutter critical, and leaves the clone on top of everything again.
    const parent = actor.get_parent() ?? global.window_group;
    parent.add_child(clone);
    parent.set_child_above_sibling(clone, actor);
    return { clone, us };
  }

  // The client has committed (or we gave up waiting): superimpose the two
  // layers and ease them apart.
  private beginCrossfade(window: MetaWindow, trigger: CommitTrigger, forced: boolean): void {
    const transition = this.active.get(window);
    if (!transition || transition.animating) return;

    const { from } = transition;
    // Animate to where the window *actually* landed, not to what we asked for.
    // A client that clamped to a minimum size is already at its final geometry
    // and should be animated to that, not to a rect it refused.
    const live = window.get_frame_rect();
    const to = copyRect(live);
    if (to.width <= 0 || to.height <= 0 || !(from.width > 0) || !(from.height > 0)) {
      this.finish(transition, { restoreActor: true });
      return;
    }

    // Mutter can move a window before the client acks the resize, so a signal
    // alone does not prove the size landed. Starting on a position-only change
    // would compute scale 1 and animate nothing, and the window would jump
    // when the real size arrived — the very failure this class exists to fix.
    // Keep waiting instead; the timeout fires forced and animates regardless.
    //
    // For a retargeted transition, a commit that has not arrived is the
    // client working through the configures it was sent before the newest:
    // it acks each in turn, the superseded ones first. The wait restarts on
    // each, so it measures the client's silence rather than the queue's
    // length; ending it while commits are still coming would show the window
    // at a superseded tile for a frame, on its way to the newest.
    if (!forced && !this.geometryLanded(transition, to)) {
      if (transition.retargeted) this.rearmWithinCap(window, transition);
      return;
    }

    transition.animating = true;
    const context = {
      kind: "crossfade" as const,
      waitMs: Math.round((GLib.get_monotonic_time() / 1000 - transition.startedAt) * 10) / 10,
      trigger,
      snapshotUs: transition.snapshotUs,
    };
    // Stop listening: further size/position changes belong to whatever happens
    // next, not to this transition.
    this.disconnectSignals(transition);
    this.crossfade(transition, to, context);
  }

  // Superimposes the two layers and eases them apart, unless the window ended
  // where it started, in which case it is put back as it was.
  private crossfade(transition: Transition, to: WorkAreaRect, context: AnimationContext): void {
    const { window, from } = transition;
    const scaleX = to.width / from.width;
    const scaleY = to.height / from.height;
    const dx = from.x - to.x;
    const dy = from.y - to.y;

    // Nothing moved and nothing resized: the client refused the geometry
    // outright (a fixed-size dialog, or a window already at its minimum width
    // — both show up in the logs as `scale (1.00, 1.00) via timeout`). There is
    // no animation to play, and crossfading a snapshot against an identical
    // window would just hide it for another 250ms. Put it back and stop.
    if (
      Math.abs(scaleX - 1) < 0.001 && Math.abs(scaleY - 1) < 0.001 &&
      dx === 0 && dy === 0
    ) {
      this.log.debug(
        "transition %s: geometry unchanged (%s), nothing to animate",
        window.get_title() ?? "unknown", context.trigger,
      );
      // Hidden for the whole wait with nothing to show for it, which a
      // record is wanted for too.
      if (meteringAnimations()) finishAnimation(window, context, null);
      this.finish(transition, { restoreActor: true });
      return;
    }

    this.log.debug(
      "transition %s: %dx%d+%d+%d -> %dx%d+%d+%d scale (%s, %s) via %s, motion %s",
      window.get_title() ?? "unknown",
      from.width, from.height, from.x, from.y,
      to.width, to.height, to.x, to.y,
      scaleX.toFixed(2), scaleY.toFixed(2), context.trigger, transition.motion.name,
    );

    this.superimpose(transition, to);
    this.easeSnapshot(transition, to, scaleX, scaleY);
    this.easeWindow(transition, context);
  }

  // Shows the real window again, transformed to stand exactly on its snapshot.
  private superimpose(transition: Transition, to: WorkAreaRect): void {
    const { window, actor, from } = transition;
    actor.opacity = restorableOpacity(transition.originalOpacity);
    // Superimpose the real window's *frame* on the snapshot. The actor is
    // allocated at its buffer rect, shadow margins included, and scales about
    // that rect's corner, so the translation has to carry the margin scaled
    // too: a plain `from - to` left the window off its snapshot by
    // margin x (1/scale - 1), a double image at every crossfade's first frame
    // (PR-48). The default pivot (top-left) is the one transformOnto assumes.
    const buffer = window.get_buffer_rect();
    const start = transformOnto(to, copyRect(buffer), from);
    actor.set_pivot_point(0, 0);
    actor.translation_x = start.translationX;
    actor.translation_y = start.translationY;
    actor.scale_x = start.scaleX;
    actor.scale_y = start.scaleY;
  }

  // Eases the snapshot onto `to` and fades it out.
  private easeSnapshot(transition: Transition, to: WorkAreaRect, scaleX: number, scaleY: number): void {
    const { clone, from } = transition;
    const areaRatio = (to.width * to.height) / (from.width * from.height);
    const growing = areaRatio >= LARGE_AREA_RATIO;
    const shrinking = areaRatio <= 1 / LARGE_AREA_RATIO;
    clone.ease({
      x: to.x,
      y: to.y,
      scale_x: scaleX,
      scale_y: scaleY,
      duration: transition.motion.ms,
      mode: transition.motion.mode,
    });
    // The snapshot's fade, apart from its motion: see LARGE_AREA_RATIO.
    if (growing) {
      clone.ease({
        opacity: 0,
        duration: Math.round(transition.motion.ms * transition.motion.growingFadeShare),
        mode: Clutter.AnimationMode.LINEAR,
      });
    } else if (shrinking) {
      clone.ease({
        opacity: 0,
        delay: Math.round(transition.motion.ms * (1 - SHRINKING_FADE_SHARE)),
        duration: Math.round(transition.motion.ms * SHRINKING_FADE_SHARE),
        mode: Clutter.AnimationMode.LINEAR,
      });
    } else {
      clone.ease({ opacity: 0, duration: transition.motion.ms, mode: transition.motion.mode });
    }
  }

  // Eases the real window from its snapshot's spot to its frame, and ends the
  // transition when that ease stops.
  private easeWindow(transition: Transition, context: AnimationContext): void {
    const { window, actor } = transition;
    let metered: (() => void) | null = null;
    actor.ease({
      translation_x: 0,
      translation_y: 0,
      scale_x: 1.0,
      scale_y: 1.0,
      duration: transition.motion.ms,
      mode: transition.motion.mode,
      // onStopped, not onComplete: a transition removed from the actor by
      // anything else — animateCascade's remove_all_transitions, say — never
      // fires onComplete, which would strand the clone on screen forever and
      // leak the map entry. onStopped fires either way.
      onStopped: () => {
        metered?.();
        // Only finish the transition this ease belongs to: a newer one may
        // have replaced it in the map already, and finish() has already
        // removed the entry for one that ended normally.
        if (this.active.get(window) === transition) {
          this.finish(transition, { restoreActor: true });
        }
      },
    });
    metered = meterEase(window, actor, context);
  }

  // The single exit path. Every field that outlives a JS frame — the clone, the
  // signal handlers, the timeout, the actor's opacity and transform — is
  // released here, so nothing can fire against a torn-down extension or leave a
  // window invisible.
  private finish(transition: Transition, options: { restoreActor: boolean; retireClone?: boolean }): void {
    this.active.delete(transition.window);
    this.disconnectSignals(transition);

    if (transition.actorDestroyId !== 0 && options.restoreActor) {
      transition.actor.disconnect(transition.actorDestroyId);
      transition.actorDestroyId = 0;
    }

    if (options.retireClone) this.retire(transition.clone);
    else transition.clone.destroy();

    if (!options.restoreActor) return;

    const { actor } = transition;
    // The window may have been closed while this transition was in flight. The
    // actor's own destroy handler covers the case where it fires first, but
    // teardown can also arrive via WindowTracker's unmanaged -> forget
    // path, and writing to a finalized GObject throws.
    if (actor.is_destroyed()) return;

    actor.remove_all_transitions();
    actor.translation_x = 0;
    actor.translation_y = 0;
    actor.scale_x = 1.0;
    actor.scale_y = 1.0;
    actor.opacity = restorableOpacity(transition.originalOpacity);
  }

  // Whether the client has finished responding to the resize, by either
  // measure: the size visibly changed, or the frame is now what we asked for.
  // With awaitArrival only the second counts, since an intermediate commit is
  // a size change too.
  //
  // The second test is not redundant. A client can refuse to shrink past its
  // minimum size, which leaves the size delta at roughly zero forever — and a
  // layout with narrow tiles produces exactly that. Without it such a window
  // waits out the whole timeout on every relayout.
  private geometryLanded(transition: Transition, to: WorkAreaRect): boolean {
    const { from, target } = transition;
    const changed =
      Math.abs(to.width - from.width) > SIZE_LANDED_EPSILON_PX ||
      Math.abs(to.height - from.height) > SIZE_LANDED_EPSILON_PX;
    const arrived =
      target !== null &&
      Math.abs(to.width - target.width) <= SIZE_LANDED_EPSILON_PX &&
      Math.abs(to.height - target.height) <= SIZE_LANDED_EPSILON_PX &&
      Math.abs(to.x - target.x) <= SIZE_LANDED_EPSILON_PX &&
      Math.abs(to.y - target.y) <= SIZE_LANDED_EPSILON_PX;
    return transition.awaitArrival ? arrived : changed || arrived;
  }

  private disconnectSignals(transition: Transition): void {
    if (transition.sizeChangedId !== 0) {
      transition.window.disconnect(transition.sizeChangedId);
      transition.sizeChangedId = 0;
    }
    if (transition.positionChangedId !== 0) {
      transition.window.disconnect(transition.positionChangedId);
      transition.positionChangedId = 0;
    }
    if (transition.timeoutId !== null) {
      GLib.source_remove(transition.timeoutId);
      transition.timeoutId = null;
    }
  }
}

// The opacity finish() writes back. A recorded 0 is never a window's resting
// state; it means the sample was taken while the actor was hidden (the shell's
// pre-fade-in state, PR-51), and restoring it would leave the window invisible
// for good. isMapping() keeps start() from sampling such an actor in the first
// place; this is the backstop for anything that slips past it.
function restorableOpacity(recorded: number): number {
  return recorded > 0 ? recorded : 255;
}

// Copies field by field. A rect straight from Mutter is an Mtk.Rectangle whose
// x/y/width/height are GObject property getters on the prototype, so
// `{ ...rect }` yields an empty object — and undefined fields here poison every
// comparison downstream into NaN, which compares false and silently disables
// the animation rather than failing.
function copyRect(rect: WorkAreaRect): WorkAreaRect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
