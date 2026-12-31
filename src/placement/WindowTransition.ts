// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import St from "gi://St";

import { Logger } from "../model/Logger.js";
import { nearer, sameRect } from "../model/Rect.js";
import { FrameMeter, work } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor, WorkAreaRect } from "../model/types.js";
import {
  type ActorTransform,
  drawnFrame,
  IDENTITY,
  isIdentity,
  transformOnto,
} from "../model/VisualFrame.js";
import {
  animateCascade,
  type AnimationContext,
  finishAnimation,
  meterEase,
  meteringAnimations,
  type Motion,
} from "./Animations.js";
import { isMaximized } from "./FrameFit.js";

// Owns in-flight window transitions, snapshots and frame-following slides,
// bridging the gap between a requested frame and the client's redraw.

// How long to wait for the client to commit the new size before giving up. A
// client that never commits (it refused, is at its minimum, or is wedged) must
// not leave its window hidden behind a snapshot longer than necessary. About 3x
// the worst commit measured (see docs/mutter.md, "Size and position changes").
const COMMIT_TIMEOUT_MS = 100;

// A relayout can touch every window on a monitor at once — a spawn burst, a
// monitor hot-plug merge — and each transition costs a GPU snapshot. Past this
// many in flight, callers fall back to the plain cascade.
const MAX_CONCURRENT = 8;

// How long, as a multiple of the commit wait, a transition that keeps being
// retargeted may keep the window hidden behind its snapshot: a slow client acks
// each configure in turn (see docs/mutter.md, "Size and position changes"). A
// client that never lands within 8px of the target (terminals snap to whole
// cells) is held for the whole cap, four times its wait, before the
// crossfade runs.
const RETARGET_CAP_FACTOR = 4;

// How long a superseded transition's snapshot takes to fade out. It is cut
// short mid-crossfade, already partly transparent, so a short fade is enough
// to keep it from vanishing in a single frame.
const RETIRE_FADE_MS = 100;

// Past this area ratio the crossfade stops showing the layer it would have to
// magnify (a thumbnail or small tile growing shows blown-up pixels; a split or
// merge stays under it). A growing window's snapshot fades out within the
// motion's growingFadeShare; a shrinking one's stays until the last
// SHRINKING_FADE_SHARE. The window stays opaque: fading both layers would let
// what is behind them show through mid-crossfade.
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
  // change of its own) and only then can it be moved to the target.
  awaitArrival?: boolean;
  // Overrides COMMIT_TIMEOUT_MS, for the same reason: two commits, plus the
  // idle between them, take longer than one.
  commitTimeoutMs?: number;
  // A longer wait for the client's first answer alone: once it has signaled,
  // and for the cap on retargets, the ordinary one holds.
  firstWaitMs?: number;
  // The window's frame, when that is a tile it was still on its way to and
  // `target` replaces (see Transition.superseded).
  superseded?: WorkAreaRect;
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
  minimizedId: number;
  actorDestroyId: number;
  timeoutId: number | null;
  // The commit wait, and when it began (ms, monotonic): a retarget restarts
  // the wait, but never past RETARGET_CAP_FACTOR times its length from the
  // start, so a run of retargets cannot keep the window hidden behind its
  // snapshot.
  timeoutMs: number;
  startedAt: number;
  // The wait being armed: firstWaitMs until the client signals.
  waitMs: number;
  // What painting the snapshot took.
  snapshotUs: number;
  // Given a newer target while still waiting for its commit (see
  // supersedePending).
  retargeted: boolean;
  // The tiles a newer target replaced before the window was drawn at them. The
  // frame can still be at one, or a late commit put it there: no place to show
  // the window, which is going elsewhere.
  superseded: WorkAreaRect[];
  // True once the crossfade has started, so a second commit signal (or the
  // timeout racing it) cannot restart the animation.
  animating: boolean;
  onReady: (() => void) | null;
  // How it moves, decided when it began.
  motion: Motion;
}

// A cascade that follows its window's frame. A "pure move" between tiles a few
// pixels apart in size is a resize to Mutter, which moves the frame only at the
// client's commit (see docs/mutter.md, "Size and position changes"). Waiting
// would cost the client's reply time, so the ease starts at once, on where the
// window is *drawn*, and each frame redoes the translation against the frame.
// It also takes over a transition whose commit wait ran out with superseded
// requests still unanswered (see leaveSuperseded): the window, `stretched`, is
// then drawn at its path's size too.
interface FollowedCascade {
  window: MetaWindow;
  actor: MetaWindowActor;
  // Where the ease started, drawn, and where it ends: what was asked of Mutter,
  // or null, once a stretched one is handed over, for the frame as it goes.
  from: WorkAreaRect;
  target: WorkAreaRect | null;
  stretched: boolean;
  // Whether the client has put the frame at `target`, not merely left it there
  // with earlier requests to answer. Read of a stretched one alone.
  answered: boolean;
  // The frame sizes the cascade expects: the frame's when it started, and
  // every target's. A frame at none of them was changed by something else (a
  // maximize, a resize drag), which the cascade must not draw over. Not for a
  // stretched one, whose client may still answer any size.
  sizes: Array<{ width: number; height: number }>;
  // Null once the ease has run its course and the window, drawn at `target`,
  // waits for its frame to get there.
  timeline: Clutter.Timeline | null;
  sizeChangedId: number;
  positionChangedId: number;
  minimizedId: number;
  actorDestroyId: number;
  // The wait for the frame once the ease is over.
  timeoutId: number | null;
  // When the cascade began (ms, monotonic): the wait for the frame ends
  // RETARGET_CAP_FACTOR x COMMIT_TIMEOUT_MS after it, as a transition's does. A
  // stretched one's restarts with each request and each answer, so it measures
  // the client's silence.
  startedAt: number;
  meter: FrameMeter | null;
  // How it moves, decided when it began.
  motion: Motion;
}

// Animates a window from one geometry to another the way GNOME Shell animates
// its own size changes (windowManager.js `_prepareAnimationInfo`): by
// crossfading two counter-scaling layers, since one actor shows the wrong
// pixels at the wrong size around the client's commit. A snapshot of the old
// pixels and the real window are superimposed at the commit and eased apart.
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

  // Commit timeouts armed.
  pendingSources(): number {
    let armed = 0;
    for (const t of this.active.values()) if (t.timeoutId !== null) armed += 1;
    for (const c of this.cascades.values())
      armed += (c.timeoutId !== null ? 1 : 0) + (c.timeline !== null ? 1 : 0);
    return armed;
  }

  // Whether a transition, or the stretched cascade one became, is in flight for
  // this window: what scales its actor is then ours.
  isActive(window: MetaWindow): boolean {
    return this.active.has(window) || this.isStretched(window);
  }

  // Whether a cascade draws this window at another size than its frame's.
  isStretched(window: MetaWindow): boolean {
    return this.cascades.get(window)?.stretched ?? false;
  }

  // Whether a transition is still waiting for its client to commit: the real
  // window is hidden, and its snapshot stands where it was.
  isPending(window: MetaWindow): boolean {
    const transition = this.active.get(window);
    return transition !== undefined && !transition.animating;
  }

  // Chrome that follows the real actor waits with it, including on timeout.
  // Returns null when placement did not leave a commit outstanding.
  afterCommit(window: MetaWindow, ready: () => void): (() => void) | null {
    const transition = this.active.get(window);
    if (!transition || transition.animating) return null;
    transition.onReady = ready;
    return () => {
      if (transition.onReady === ready) transition.onReady = null;
    };
  }

  private notifyReady(transition: Transition): void {
    const ready = transition.onReady;
    transition.onReady = null;
    ready?.();
  }

  // Where the window is drawn right now when an animation of ours has it off
  // its frame, else null. A placement that supersedes an animation starts the
  // next one from here, or the window leaps back first. While a transition waits
  // for its commit the snapshot is seen, at `from`; once it crossfades, the real
  // window's transform is read. Otherwise only a translation can be ours.
  drawnFrame(window: MetaWindow): WorkAreaRect | null {
    const transition = this.active.get(window);
    if (transition && !transition.animating) return copyRect(transition.from);
    const cascade = this.cascades.get(window);
    if (cascade?.stretched) return this.cascadeDrawn(cascade);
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
  // applies it; false, doing nothing, when there is none. Only arrival at the
  // new target counts from now, as the client may still commit the superseded
  // one. The commit wait restarts, within a cap from the first start. Applied
  // even when equal to the frame: a swap straight back must override the configure.
  supersedePending(window: MetaWindow, target: WorkAreaRect, applyGeometry: () => void): boolean {
    const transition = this.active.get(window);
    if (!transition || transition.animating) return false;
    // A relayout that asks for the target already in flight (another
    // window's change, a focus change) has nothing to add: sending it again
    // would only queue one more configure for a client that is already slow.
    if (transition.target !== null && sameRect(transition.target, target)) return true;
    transition.superseded.push(copyRect(window.get_frame_rect()));
    if (transition.target !== null) transition.superseded.push(transition.target);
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
    this.armTimeout(window, transition, Math.max(1, Math.min(transition.waitMs, left)));
  }

  // Ends a window's transition for a placement that takes over from it. Like
  // cancel(), except that a snapshot already crossfading fades out instead of
  // vanishing in one frame. The caller reads drawnFrame() first: this resets
  // the actor.
  supersede(window: MetaWindow): void {
    // Handed to a plain ease, from where it is drawn: the placement that
    // supersedes it starts from there. A stretched one has no plain ease.
    if (this.isStretched(window)) this.dropCascade(window, true);
    else this.handOverCascade(window);
    const transition = this.active.get(window);
    if (!transition) return;
    this.finish(transition, { restoreActor: true, retireClone: transition.animating });
  }

  // Whether the shell's window-open (map) animation still owns this window's
  // actor, so nothing here may touch it (see docs/mutter.md, "Animations and
  // effects"). Opacity is the test (0 on every NORMAL map), not scale, which our
  // crossfade eases too. Our own hide is excluded: start() holds an actor at 0
  // until the client commits, and a superseding relayout must still cancel it.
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
      this.log.debug("map animation in flight for %s; skipping transition", window.get_title() ?? "unknown");
      return false;
    }

    // A transition already running is stale once a new target arrives: end it
    // before snapshotting, or the snapshot captures a half-faded frame. `from`
    // is where the window was drawn (drawnFrame), so the new snapshot takes
    // over there; it is unscaled whatever the actor's transform (see
    // docs/mutter.md, "Window actors and visibility").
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
      minimizedId: 0,
      actorDestroyId: 0,
      timeoutId: null,
      timeoutMs: options?.commitTimeoutMs ?? COMMIT_TIMEOUT_MS,
      startedAt: GLib.get_monotonic_time() / 1000,
      waitMs: options?.firstWaitMs ?? options?.commitTimeoutMs ?? COMMIT_TIMEOUT_MS,
      snapshotUs: shot.us,
      retargeted: false,
      superseded: options?.superseded ? [copyRect(options.superseded)] : [],
      animating: false,
      onReady: null,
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
    // Opacity, not the shell's freeze(): a missed thaw leaves a window actor
    // permanently frozen (see docs/mutter.md, "Animations and effects"), a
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

    const onCommit = (trigger: CommitTrigger) => (): void => this.beginCrossfade(window, trigger, false);
    transition.sizeChangedId = window.connect("size-changed", onCommit("size-changed"));
    transition.positionChangedId = window.connect("position-changed", onCommit("position-changed"));
    // The shell is about to shrink the window itself, which ending the wait
    // later would cut short.
    transition.minimizedId = window.connect("notify::minimized", () => this.cancel(window));
    this.armTimeout(window, transition, transition.waitMs);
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
    return this.follow(window, copyRect(from), copyRect(target), false, this.motion());
  }

  private follow(
    window: MetaWindow,
    from: WorkAreaRect,
    target: WorkAreaRect,
    stretched: boolean,
    motion: Motion,
  ): boolean {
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
      from,
      target,
      stretched,
      answered: false,
      sizes: [{ width: target.width, height: target.height }],
      timeline: null,
      sizeChangedId: 0,
      positionChangedId: 0,
      minimizedId: 0,
      actorDestroyId: 0,
      timeoutId: null,
      startedAt: GLib.get_monotonic_time() / 1000,
      meter: null,
      motion,
    };
    c.sizes.push({ width: start.width, height: start.height });
    c.actorDestroyId = actor.connect("destroy", () => {
      c.actorDestroyId = 0;
      this.dropCascade(window, false);
    });
    // The frame moves at the commit, between two frames of the ease: the
    // window is redrawn where it should be before that paint, not after it.
    c.sizeChangedId = window.connect("size-changed", () => this.cascadeFrameChanged(c));
    c.positionChangedId = window.connect("position-changed", () => this.cascadeFrameChanged(c));
    // The shell shrinks a minimized window by its scale, which a stretched one
    // would go on writing over.
    c.minimizedId = window.connect("notify::minimized", () => {
      if (c.stretched) this.dropCascade(window, true);
    });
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
    c.answered = false;
    if (c.stretched) c.startedAt = GLib.get_monotonic_time() / 1000;
    c.sizes.push({ width: target.width, height: target.height });
    if (drawn) {
      // A new animation, counted as followCascade's first one is.
      work.cascades += 1;
      this.runCascade(c, drawn);
    } else {
      this.dropCascade(window, true);
    }
    // Last: a move alone moves the frame, and signals it, from inside the call,
    // and a cascade whose ease was over would take that for its end.
    applyGeometry();
    return true;
  }

  // Where a following cascade has the window drawn: where the ease has it,
  // or its target once the ease is over; only a stretched one is drawn at that
  // size. Not the frame plus the translation: called from a frame signal, the
  // translation is still the one worked out against the frame before, and the
  // sum is off by however far the frame has just moved, a spot never painted.
  private cascadeDrawn(c: FollowedCascade): WorkAreaRect | null {
    if (c.actor.is_destroyed()) return null;
    const to = c.target ?? copyRect(c.window.get_frame_rect());
    if (c.timeline === null) return copyRect(to);
    const p = c.timeline.get_progress();
    const at = (side: keyof WorkAreaRect): number => c.from[side] + (to[side] - c.from[side]) * p;
    return { x: at("x"), y: at("y"), width: at("width"), height: at("height") };
  }

  // (Re)starts the ease from `from`.
  private runCascade(c: FollowedCascade, from: WorkAreaRect): void {
    this.stopCascadeClock(c);
    c.from = copyRect(from);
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

  private cascadeFrameChanged(c: FollowedCascade): void {
    if (c.stretched && c.target !== null) {
      c.answered = landedAt(c.window.get_frame_rect(), c.target);
      c.startedAt = GLib.get_monotonic_time() / 1000;
      if (c.timeoutId !== null) this.armCascadeWait(c);
    }
    this.followFrame(c);
  }

  // Draws the window where the ease has it, against its frame as it is now.
  private followFrame(c: FollowedCascade): void {
    if (this.cascades.get(c.window) !== c) return;
    const frame = c.window.get_frame_rect();
    if (c.actor.is_destroyed()) {
      this.dropCascade(c.window, true);
      return;
    }
    if (
      !c.stretched &&
      !c.sizes.some(
        (size) =>
          Math.abs(frame.width - size.width) <= SIZE_LANDED_EPSILON_PX &&
          Math.abs(frame.height - size.height) <= SIZE_LANDED_EPSILON_PX,
      )
    ) {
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
    if (c.stretched) {
      setTransform(c.actor, transformOnto(copyRect(frame), copyRect(c.window.get_buffer_rect()), drawn));
      return;
    }
    c.actor.translation_x = drawn.x - frame.x;
    c.actor.translation_y = drawn.y - frame.y;
  }

  private atTarget(c: FollowedCascade, frame: WorkAreaRect): boolean {
    if (c.target === null) return true;
    if (c.stretched) return c.answered;
    return Math.abs(frame.x - c.target.x) <= 1 && Math.abs(frame.y - c.target.y) <= 1;
  }

  // The ease has run its course. The window stays drawn at its target until its
  // frame gets there, within the transition's cap (400ms from the start); a
  // slow client lands where the window is already drawn. Past the cap it eases
  // to wherever the frame is, and a later commit lands with a jump.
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
    if (this.cascades.get(c.window) === c) this.armCascadeWait(c);
  }

  private armCascadeWait(c: FollowedCascade): void {
    if (c.timeoutId !== null) GLib.source_remove(c.timeoutId);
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
  // to its frame: what comes next (a snapshot transition, an unanimated
  // placement, the shell's own maximize animation, a grab) knows how to take
  // over from that. A stretched one eases its size too, which no plain ease
  // does: it goes on, to the frame. Safe to call for a window with no cascade.
  handOverCascade(window: MetaWindow): void {
    // A transition still waiting must not become a stretched cascade once its
    // wait runs out: it goes to the frame, as before any request was superseded.
    const transition = this.active.get(window);
    if (transition) transition.superseded = [];
    const c = this.cascades.get(window);
    if (!c || c.target === null) return;
    const drawn = this.cascadeDrawn(c);
    if (c.stretched && drawn) {
      c.target = null;
      this.runCascade(c, drawn);
      return;
    }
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
    window.disconnect(c.minimizedId);
    const { actor } = c;
    if (actor.is_destroyed()) {
      if (restoreActor && c.stretched) keepOverPivot(actor);
      return;
    }
    if (c.actorDestroyId !== 0) actor.disconnect(c.actorDestroyId);
    if (!restoreActor) return;
    if (c.stretched) {
      setTransform(actor, IDENTITY);
      return;
    }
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
  // window's own footprint. Parented immediately, unlike the shell's: the real
  // actor is hidden by opacity, not frozen, so anything later would leave a
  // hole until the commit.
  private snapshot(
    window: MetaWindow,
    actor: MetaWindowActor,
    from: WorkAreaRect,
  ): { clone: St.Widget; us: number } | null {
    let content: Clutter.Content | null;
    const startedUs = GLib.get_monotonic_time();
    try {
      // Lays the actor out if its client has just committed: until then it is
      // where it was, outside the frame painted here, and the snapshot is empty
      // (see docs/mutter.md, "Window actors and visibility").
      actor.get_allocation_box();
      // get_frame_rect() already returns the Mtk.Rectangle this wants.
      // paint_to_content throws, and a failure here only means falling back to
      // the plain cascade.
      content = actor.paint_to_content(window.get_frame_rect());
    } catch (error) {
      this.log.debug("paint_to_content failed for %s: %s", window.get_title() ?? "unknown", String(error));
      return null;
    }
    if (!content) return null;
    const us = GLib.get_monotonic_time() - startedUs;
    work.snapshots += 1;
    work.snapshotUs += us;

    // Named after its window so a frame trace can tell whose stand-in it is.
    const clone = new St.Widget({ reactive: false, content, name: `parquet-clone:${window.get_id()}` });
    // Composite the clone as one flat image so the opacity fade does not
    // dissolve its parts separately.
    clone.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
    clone.set_position(from.x, from.y);
    clone.set_size(from.width, from.height);

    // Directly above this window's own actor, in whatever group it lives in, not
    // Main.uiGroup: that sits above every window, so with several clones the
    // focused window would seem to sink beneath its neighbors.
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

    // A signal alone does not prove the size landed: Mutter can move a window
    // before the client acks (see docs/mutter.md, "Size and position changes"),
    // and starting then would animate nothing. Keep waiting; the timeout fires
    // forced. A retargeted transition's wait restarts on each commit, so it
    // measures the client's silence and never shows a superseded tile.
    if (!forced && !this.geometryLanded(transition, to)) {
      transition.waitMs = transition.timeoutMs;
      if (transition.retargeted) this.rearmWithinCap(window, transition);
      return;
    }
    if (forced && this.leaveSuperseded(transition, to)) return;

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
    this.notifyReady(transition);
  }

  // The wait ran out with superseded requests unanswered. The frame, `live`, is
  // at one of their tiles, or at the target only because it never left it and a
  // late commit is about to take it away. Eased to its frame the window would be
  // drawn where it is not going: it goes to its target instead, stretched until
  // the client redraws. Returns whether it does. A maximized window is the
  // shell's, and one that rounds its size near the target has answered.
  private leaveSuperseded(transition: Transition, live: WorkAreaRect): boolean {
    const { window, from, target, superseded, motion } = transition;
    if (target === null || superseded.length === 0 || isMaximized(window) || window.minimized) return false;
    if (!landedAt(live, target) && !this.isSuperseded(transition, live)) return false;
    this.log.debug(
      "%s has superseded requests to answer; drawing it on its way to the newest tile",
      window.get_title() ?? "unknown",
    );
    this.finish(transition, { restoreActor: true, retireClone: true });
    if (this.follow(window, from, target, true, motion)) work.cascades += 1;
    return true;
  }

  // Whether `live`, the window's frame, is still a tile it is not to go to.
  private isSuperseded({ target, superseded }: Transition, live: WorkAreaRect): boolean {
    return target !== null && superseded.some((old) => nearer(live, old, target));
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
    // outright (a fixed-size dialog, or a window already at its minimum width;
    // both log as `scale (1.00, 1.00) via timeout`). Crossfading a snapshot
    // against an identical window would just hide it for the length of the
    // animation. Put it back and stop.
    if (Math.abs(scaleX - 1) < 0.001 && Math.abs(scaleY - 1) < 0.001 && dx === 0 && dy === 0) {
      this.log.debug(
        "transition %s: geometry unchanged (%s), nothing to animate",
        window.get_title() ?? "unknown",
        context.trigger,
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
      from.width,
      from.height,
      from.x,
      from.y,
      to.width,
      to.height,
      to.x,
      to.y,
      scaleX.toFixed(2),
      scaleY.toFixed(2),
      context.trigger,
      transition.motion.name,
    );

    this.superimpose(transition, to);
    this.easeSnapshot(transition, to, scaleX, scaleY);
    this.easeWindow(transition, context);
  }

  // Shows the real window again, transformed to stand exactly on its snapshot.
  private superimpose(transition: Transition, to: WorkAreaRect): void {
    const { window, actor, from } = transition;
    actor.opacity = restorableOpacity(transition.originalOpacity);
    // Superimpose the real window's *frame* on the snapshot. The actor scales
    // about its buffer rect's corner, shadow margins included, so the
    // translation carries the margin scaled too, or the window is off its
    // snapshot (see docs/mutter.md, "Window actors and visibility").
    const buffer = window.get_buffer_rect();
    setTransform(actor, transformOnto(to, copyRect(buffer), from));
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
    this.notifyReady(transition);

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

  // Whether the client has finished responding to the resize: the size visibly
  // changed, or the frame is what we asked for. With awaitArrival only the
  // second counts, since an intermediate commit is a size change too. The
  // second test is needed: a client can refuse to shrink past its minimum, so
  // the delta stays near zero and the window would wait out the whole timeout. A
  // frame at a superseded tile has changed too, but not for this request.
  private geometryLanded(transition: Transition, to: WorkAreaRect): boolean {
    const { from, target } = transition;
    const changed =
      Math.abs(to.width - from.width) > SIZE_LANDED_EPSILON_PX ||
      Math.abs(to.height - from.height) > SIZE_LANDED_EPSILON_PX;
    const arrived = target !== null && landedAt(to, target);
    if (transition.awaitArrival) return arrived;
    return arrived || (changed && !this.isSuperseded(transition, to));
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
    if (transition.minimizedId !== 0) {
      transition.window.disconnect(transition.minimizedId);
      transition.minimizedId = 0;
    }
    if (transition.timeoutId !== null) {
      GLib.source_remove(transition.timeoutId);
      transition.timeoutId = null;
    }
  }
}

// Whether a frame is where it was asked to be, but for what a client rounds.
function landedAt(frame: WorkAreaRect, target: WorkAreaRect): boolean {
  return (
    Math.abs(frame.width - target.width) <= SIZE_LANDED_EPSILON_PX &&
    Math.abs(frame.height - target.height) <= SIZE_LANDED_EPSILON_PX &&
    Math.abs(frame.x - target.x) <= SIZE_LANDED_EPSILON_PX &&
    Math.abs(frame.y - target.y) <= SIZE_LANDED_EPSILON_PX
  );
}

// Draws the actor transformed by `t` about its top-left corner.
function setTransform(actor: MetaWindowActor, t: ActorTransform): void {
  actor.set_pivot_point(0, 0);
  actor.translation_x = t.translationX;
  actor.translation_y = t.translationY;
  actor.scale_x = t.scaleX;
  actor.scale_y = t.scaleY;
}

// Draws an actor transformed by setTransform where it was, about the pivot it
// has now: the shell closes a window by its scale about its center, which moves
// a stretched one aside.
function keepOverPivot(actor: MetaWindowActor): void {
  const [x, y] = actor.get_pivot_point();
  actor.translation_x -= x * actor.width * (1 - actor.scale_x);
  actor.translation_y -= y * actor.height * (1 - actor.scale_y);
}

// The opacity finish() writes back. A recorded 0 is never a window's resting
// state; it means the sample was taken while the actor was hidden (the shell's
// pre-fade-in state), and restoring it would leave the window invisible for
// good. isMapping() keeps start() from sampling such an actor; this is the
// backstop for anything that slips past it.
function restorableOpacity(recorded: number): number {
  return recorded > 0 ? recorded : 255;
}

// Copies field by field: `{ ...rect }` on an Mtk.Rectangle yields an empty
// object (see docs/mutter.md, "Window properties"), and the undefined
// fields would poison every comparison downstream into NaN, which compares
// false and silently disables the animation rather than failing.
function copyRect(rect: WorkAreaRect): WorkAreaRect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
