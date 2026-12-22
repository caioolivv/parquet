// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import St from "gi://St";

import { Logger } from "../model/Logger.js";
import { animationLog, type AnimationRecord, FrameMeter, recordAnimation } from "../model/Stats.js";
import type { MetaWindow, MetaWindowActor } from "../model/types.js";

// Shared motion policy and animation utilities for window placement, so
// slides and size transitions honor the desktop's animation setting and
// report their timing in the same way.

// How long a window takes to move or resize to a new tile, and its curve.
// Quick: the layout making room for a window that opened or closed; GNOME's
// 150ms, on a gentler curve than its ease-out-expo (over half the way in one
// frame). Deliberate: a change the user asked for, where windows travel far and
// an expo reads as a jump; ease-out-cubic is how GNOME slides workspaces.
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
  deliberate: {
    name: "deliberate",
    ms: 220,
    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
    growingFadeShare: 0.17,
  },
};

export function motionOf(kind: MotionKind): Motion {
  return MOTIONS[kind];
}

// Whether to animate. Only the desktop decides: animating is part of how this
// tiler works, so it has no switch of its own. `actor.ease` follows
// St.Settings by itself; what does not is everything around an ease (the
// snapshot, the wait for a client's commit, a timeline). See docs/mutter.md,
// "Animations and effects". Read each time, so a change applies at once.
export function animationsEnabled(): boolean {
  return St.Settings.get().enable_animations;
}

const log = new Logger("Animation");

// Whether animations are timed: at the debug level, so a real session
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
    r.kind,
    JSON.stringify(r.window),
    r.monitor,
    r.waitMs ?? "-",
    r.trigger ?? "-",
    r.snapshotUs ?? "-",
    frames?.firstFrameMs ?? "-",
    frames?.frames ?? "-",
    frames?.longestGapMs ?? "-",
    frames?.ranMs ?? "-",
  );
}

interface Timeline {
  connect(signal: "new-frame", handler: () => void): number;
}

// Counts the frames of the ease just started on `actor`, by the transition it
// created. The result belongs in the ease's onStopped. Null when not metering,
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

// Slide the actor from its old position to its new one, right after
// move_resize_frame: the translation offsets the actor back to where it was
// *drawn* (not its old frame, while a cascade is in flight), then eases to
// (0,0). Only for moves: a size change goes through WindowTransitions. Resets
// scale_x/y so an interrupted transition cannot leave an actor stretched.
export function animateCascade(
  window: MetaWindow,
  actor: MetaWindowActor,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  motion: Motion,
): void {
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
      // Floating-point drift in the interpolation could leave a fraction.
      actor.translation_x = 0;
      actor.translation_y = 0;
    },
    onStopped: () => metered?.(),
  });
  metered = meterEase(window, actor, { kind: "cascade", waitMs: null, trigger: null, snapshotUs: null });
}
