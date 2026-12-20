// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import St from "gi://St";
import { Logger } from "../model/Logger.js";
import { animationLog, type AnimationRecord, FrameMeter, recordAnimation } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";

// How long a window takes to move or resize to a new tile, and the curve it
// follows (PR-80). Two kinds:
//
// - Quick: the layout making room for a window that opened, or closing the
//   gap of one that closed. It takes the 150ms of GNOME's own open animation,
//   so the neighbours settle as the new window does, but on a gentler curve:
//   that animation's ease-out-expo covers over half of the way in one frame,
//   which made opening beside other windows feel faster than GNOME (PR-81).
// - Deliberate: a change the user asked for (a move, a swap, a resize, focus
//   mode). Windows travel far, often a whole tile, where an expo reads as a
//   jump. An ease-out-cubic, the curve GNOME slides workspaces on, covers
//   about a fifth of the way in its first frame and reads as one motion; 220ms
//   was picked by feel against 150-250ms on expo, quad and cubic curves (GNOME
//   moves windows over 250ms on an ease-out-quad).
export type MotionKind = "quick" | "deliberate";

export interface Motion {
  name: MotionKind;
  ms: number;
  mode: number;
  // The share of the animation over which a window growing past
  // WindowTransition's LARGE_AREA_RATIO fades its snapshot out: done while the
  // snapshot is still near its own size, which a front-loaded curve reaches
  // sooner.
  growingFadeShare: number;
}

const MOTIONS: Record<MotionKind, Motion> = {
  quick: { name: "quick", ms: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD, growingFadeShare: 0.25 },
  deliberate: { name: "deliberate", ms: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC, growingFadeShare: 0.17 },
};

let motionKind: MotionKind = "deliberate";

// Runs `fn` with the windows it moves taking the motion of `kind`: what a
// transition or cascade started inside it keeps for its whole run.
export function withMotion<T>(kind: MotionKind, fn: () => T): T {
  const was = motionKind;
  motionKind = kind;
  try {
    return fn();
  } finally {
    motionKind = was;
  }
}

// The motion for a window starting to move now.
export function currentMotion(): Motion {
  return MOTIONS[motionKind];
}

// Whether to animate. Only the desktop decides (PR-67): animating is part of
// how this tiler works, so it has no switch of its own. St.Settings is where
// the shell reads org.gnome.desktop.interface enable-animations, and is also
// off while something inhibits animations (software rendering, a remote
// desktop). `actor.ease` follows it by itself; what does not is everything
// around an ease: the snapshot, the wait for a client's commit, a timeline.
// Read each time, so a change applies at once.
export function animationsEnabled(): boolean {
  return St.Settings.get().enable_animations;
}

const log = new Logger("Animation");

// Whether animations are timed (PR-68): at the debug level, so a real session
// can be captured, or when a test asks.
export function meteringAnimations(): boolean {
  return log.debugEnabled || animationLog.metering;
}

export type AnimationContext = Pick<AnimationRecord, "kind" | "waitMs" | "trigger" | "snapshotUs">;

export function finishAnimation(
  window: MetaWindow,
  context: AnimationContext,
  frames: AnimationRecord["frames"],
): void {
  const r = recordAnimation({
    ...context,
    window: window.get_title() ?? "unknown",
    monitor: window.get_monitor(),
    frames,
  });
  if (!log.debugEnabled) return;
  log.debug(
    "anim kind=%s win=%s mon=%d wait=%s trigger=%s snapshot=%s first=%s frames=%s gap=%s ran=%s",
    r.kind, JSON.stringify(r.window), r.monitor, r.waitMs ?? "-", r.trigger ?? "-",
    r.snapshotUs ?? "-", frames?.firstFrameMs ?? "-", frames?.frames ?? "-",
    frames?.longestGapMs ?? "-", frames?.ranMs ?? "-",
  );
}

interface Timeline {
  connect(signal: "new-frame", handler: () => void): number;
}

// Counts the frames of the ease just started on `actor`, by the transition it
// created. Call the result from the ease's onStopped. Null when not metering,
// or when the ease made no transition to follow.
export function meterEase(
  window: MetaWindow,
  actor: MetaWindowActor,
  context: AnimationContext,
): (() => void) | null {
  if (!meteringAnimations()) return null;
  let timeline: Timeline | null = null;
  for (const name of ["translation-x", "translation-y", "scale-x", "scale-y"]) {
    timeline = (actor.get_transition(name) ?? null) as Timeline | null;
    if (timeline) break;
  }
  if (!timeline) return null;
  const meter = new FrameMeter(GLib.get_monotonic_time());
  // Dies with the transition, so there is nothing to disconnect.
  timeline.connect("new-frame", () => meter.tick(GLib.get_monotonic_time()));
  return () => finishAnimation(window, context, meter.summary(GLib.get_monotonic_time()));
}

// Slide the actor from its old position to its new position.
// Call immediately after move_resize_frame: the translation offsets the actor
// back to where it was visually and then eases it to (0,0). `from` is where
// the window was *drawn* before the move, which is not its old frame when a
// cascade was still in flight: starting from the frame there made the window
// jump back for a frame before easing on (PR-48).
//
// For placements that only *move* a window. A size change cannot be animated
// on the actor alone — its pixels are the wrong size for part of the flight
// whichever way you scale it — and goes through WindowTransitions instead.
// Resets any leftover scale_x/y so a transition interrupted mid-flight can't
// leave an actor visually stretched.
export function animateCascade(
  window: MetaWindow,
  actor: MetaWindowActor,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): void {
  const motion = currentMotion();
  const dx = fromX - toX;
  const dy = fromY - toY;
  if (dx === 0 && dy === 0) return;

  actor.remove_all_transitions();
  actor.scale_x = 1.0;
  actor.scale_y = 1.0;
  actor.translation_x = dx;
  actor.translation_y = dy;
  let metered: (() => void) | null = null;
  actor.ease({
    translation_x: 0,
    translation_y: 0,
    duration: motion.ms,
    mode: motion.mode,
    onComplete: () => {
      // Snap to exact zero to guard against floating-point drift in
      // the interpolation.
      actor.translation_x = 0;
      actor.translation_y = 0;
    },
    onStopped: () => metered?.(),
  });
  metered = meterEase(window, actor, { kind: "cascade", waitMs: null, trigger: null, snapshotUs: null });
}
