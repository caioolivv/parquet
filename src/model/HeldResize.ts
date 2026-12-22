// SPDX-License-Identifier: GPL-3.0-or-later

// How a held resize shortcut moves its split, after the step its press takes.

// The share of a split one press of a resize shortcut moves it by.
export const RESIZE_STEP = 0.05;
// How long a key is held before the resize goes on by itself: longer than a
// tap, and late enough that the step's animation is all but done.
export const HOLD_DELAY_MS = 150;
// The share of the split a held shortcut covers in a second.
export const HOLD_RATE = 0.5;
// The most one tick counts for, three frames at 60Hz: a stalled frame holds the
// split up instead of making it jump.
export const LONGEST_TICK_MS = 50;

// How long the key counts as held, `elapsedMs` after it counted as `heldMs`.
export function advanceHeld(heldMs: number, elapsedMs: number): number {
  return heldMs + Math.min(elapsedMs, LONGEST_TICK_MS);
}

// Where a split held since `heldMs` ago belongs, from `base`, the ratio the
// press left it at. Worked out from the time held, so that frames that come
// unevenly add up to no drift.
export function heldRatio(base: number, sign: 1 | -1, heldMs: number): number {
  return base + sign * HOLD_RATE * (Math.max(0, heldMs - HOLD_DELAY_MS) / 1000);
}
