// SPDX-License-Identifier: GPL-3.0-or-later

// How fast the extension's own animations run (issue #113): one of four paces,
// "normal" being the pace each animation is designed at (GNOME's own, for the
// ones that move windows). Every duration goes through `scaledMs`, so a change
// applies from the next animation on.
//
// The factors are the ones Just Perfection gives GNOME's animations (its
// "slow", "fast" and "fastest"). GNOME's own slow-down factor, which that
// extension sets and which Clutter applies to every ease and timeline by
// itself, comes on top of them.

export type AnimationSpeed = "slow" | "normal" | "fast" | "fastest";

// How many times as long as designed each pace takes.
const FACTORS: Record<AnimationSpeed, number> = { slow: 1.3, normal: 1, fast: 0.8, fastest: 0.2 };

export function isAnimationSpeed(value: string): value is AnimationSpeed {
  return Object.prototype.hasOwnProperty.call(FACTORS, value);
}

let factor = FACTORS.normal;

// A name that is not one of the four is taken as "normal".
export function setAnimationSpeed(value: string): void {
  factor = isAnimationSpeed(value) ? FACTORS[value] : FACTORS.normal;
}

// `ms`, as long as an animation designed at that length takes at the user's
// speed, and never under a millisecond.
export function scaledMs(ms: number): number {
  return Math.max(1, Math.round(ms * factor));
}
