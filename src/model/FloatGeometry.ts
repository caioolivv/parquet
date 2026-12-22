// SPDX-License-Identifier: GPL-3.0-or-later

import type { WorkAreaRect } from "./types.js";

// Geometry for placing floating windows and interpreting their frames, so
// a temporary placement can be distinguished from a position the user chose.

// Absolute floor for a floated window, in pixels: a guard against degenerate
// work areas and nonsense captures, not a size policy.
const MIN_FLOAT_SIZE_PX = 200;

// A capture covering this much of either work-area axis is a maximized or
// near-full-screen window, not the app's preferred size, so it is not "natural".
const NATURAL_MAX_FRACTION = 0.9;

// ±2px: the same kind of slack as Rect.withinPixel, one pixel wider
// because a float's geometry survives a round trip through the client (which
// may round to a cell/character grid) rather than being re-read immediately.
const MOVED_TOLERANCE_PX = 2;

export interface FloatFrameInputs {
  workArea: WorkAreaRect;
  // The window's frame as captured at spawn, before it was tiled, or null when
  // there is no capture (adopted at enable(), spawned maximized). An input, so
  // the geometry stays free of Mutter.
  natural: WorkAreaRect | null;
  // Fraction of the work area to use when `natural` is absent or unusable.
  fraction: number;
  // The smallest frame the window accepts, 0 on an axis without a minimum.
  min: { width: number; height: number };
}

export type FloatFrameSource = "natural" | "fraction";

export interface FloatFrameResult {
  rect: WorkAreaRect;
  source: FloatFrameSource;
}

// Picks the size and position a window should take when it is floated: the
// app's own spawn size when we have a usable one, otherwise a fraction of the
// work area — centered either way, on the work area it is given. Never under
// the window's minimum: it would take that size from the same corner and end
// up off center.
export function computeFloatFrame(inputs: FloatFrameInputs): FloatFrameResult {
  const { workArea, natural, fraction, min } = inputs;

  let width: number;
  let height: number;
  let source: FloatFrameSource;

  if (natural && isUsableNatural(natural, workArea)) {
    width = natural.width;
    height = natural.height;
    source = "natural";
  } else {
    width = workArea.width * fraction;
    height = workArea.height * fraction;
    source = "fraction";
  }

  width = Math.max(min.width, clamp(Math.trunc(width), workArea.width));
  height = Math.max(min.height, clamp(Math.trunc(height), workArea.height));

  return {
    rect: {
      x: workArea.x + Math.max(0, Math.trunc((workArea.width - width) / 2)),
      y: workArea.y + Math.max(0, Math.trunc((workArea.height - height) / 2)),
      width,
      height,
    },
    source,
  };
}

// True when the window still sits where we put it: the user has not dragged
// it since. Position only: many clients adjust the size they are handed, so
// comparing width or height would report them as moved the instant they float.
export function isStillAtPlacement(placed: WorkAreaRect, live: WorkAreaRect): boolean {
  return (
    Math.abs(placed.x - live.x) <= MOVED_TOLERANCE_PX && Math.abs(placed.y - live.y) <= MOVED_TOLERANCE_PX
  );
}

// True when a rect covers most of the work area — a maximized or
// near-full-screen window. Such a frame carries no positional intent: its
// center is just the center of the screen.
export function coversMostOfWorkArea(rect: WorkAreaRect, workArea: WorkAreaRect): boolean {
  return (
    rect.width >= workArea.width * NATURAL_MAX_FRACTION &&
    rect.height >= workArea.height * NATURAL_MAX_FRACTION
  );
}

function isUsableNatural(natural: WorkAreaRect, workArea: WorkAreaRect): boolean {
  if (natural.width < MIN_FLOAT_SIZE_PX || natural.height < MIN_FLOAT_SIZE_PX) {
    return false;
  }
  return (
    natural.width < workArea.width * NATURAL_MAX_FRACTION &&
    natural.height < workArea.height * NATURAL_MAX_FRACTION
  );
}

function clamp(value: number, max: number): number {
  // max wins over the floor: a work area smaller than MIN_FLOAT_SIZE_PX is
  // degenerate, and overflowing it would be worse than being too small.
  return Math.min(max, Math.max(MIN_FLOAT_SIZE_PX, value));
}
