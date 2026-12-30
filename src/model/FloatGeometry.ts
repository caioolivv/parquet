// SPDX-License-Identifier: GPL-3.0-or-later

import type { Direction } from "./LayoutTree.js";
import type { MetaWindow, WindowFrame, WorkAreaRect } from "./types.js";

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

// The share of the work area's width or height one press moves a float by.
const MOVE_STEP_FRACTION = 0.05;

// `frame` one step toward `direction`, stopped at the work area's edge, or null
// when it is at that edge or past it. The size stays.
export function floatStep(
  frame: WorkAreaRect,
  area: WorkAreaRect,
  direction: Direction,
): WorkAreaRect | null {
  const horizontal = direction === "left" || direction === "right";
  const step = Math.round((horizontal ? area.width : area.height) * MOVE_STEP_FRACTION);
  const { x, y, width, height } = frame;
  switch (direction) {
    case "left":
      return x <= area.x ? null : { x: Math.max(area.x, x - step), y, width, height };
    case "up":
      return y <= area.y ? null : { x, y: Math.max(area.y, y - step), width, height };
    case "right": {
      const last = area.x + area.width - width;
      return x >= last ? null : { x: Math.min(last, x + step), y, width, height };
    }
    case "down": {
      const last = area.y + area.height - height;
      return y >= last ? null : { x, y: Math.min(last, y + step), width, height };
    }
  }
}

// `frame` just inside the edge of `area` it comes in by, moving `direction`,
// its other coordinate kept within the area. One too large for the area keeps
// its top left corner inside.
export function floatEntry(frame: WorkAreaRect, area: WorkAreaRect, direction: Direction): WorkAreaRect {
  const { width, height } = frame;
  const x = direction === "right" ? area.x : direction === "left" ? area.x + area.width - width : frame.x;
  const y = direction === "down" ? area.y : direction === "up" ? area.y + area.height - height : frame.y;
  return {
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
    width,
    height,
  };
}

// Drawing in cells, as a terminal does, a client settles up to a cell short
// of the size it was sent; further off, the size is another one.
const CELL_PX = 40;

export function isWithinCell(sent: WorkAreaRect, live: WorkAreaRect): boolean {
  return Math.abs(sent.width - live.width) <= CELL_PX && Math.abs(sent.height - live.height) <= CELL_PX;
}

export interface Point {
  x: number;
  y: number;
}

export function centerOf({ x, y, width, height }: WorkAreaRect): Point {
  return { x: x + width / 2, y: y + height / 2 };
}

// A float's frame and the point it is resized around: its exact center, which
// the frame's whole pixels can miss by half of one.
export interface CenteredFrame {
  frame: WorkAreaRect;
  center: Point;
}

export type Side = "width" | "height";

// The frame sizes a client accepts: 0 on an axis without a limit.
export interface SizeLimits {
  min: Record<Side, number>;
  max: Record<Side, number>;
}

// The furthest `side` of `frame` can grow or shrink, by `sign`: its present
// size when that is already at or past the limit.
export function floatSizeLimit(
  frame: WorkAreaRect,
  area: WorkAreaRect,
  { min, max }: SizeLimits,
  side: Side,
  sign: 1 | -1,
): number {
  if (sign > 0) return Math.max(frame[side], Math.min(max[side] || Infinity, area[side]));
  return Math.min(frame[side], min[side] || MIN_FLOAT_SIZE_PX);
}

// `from` with `side` at `size`, around its center, or pushed back inside the
// work area, which moves the center.
export function floatSized(
  { frame, center }: CenteredFrame,
  area: WorkAreaRect,
  side: Side,
  size: number,
): CenteredFrame {
  const start = side === "width" ? "x" : "y";
  const centered = Math.round(center[start] - size / 2);
  const at = Math.max(area[start], Math.min(centered, area[start] + area[side] - size));
  return {
    frame: { ...frame, [start]: at, [side]: size },
    center: at === centered ? center : { ...center, [start]: at + size / 2 },
  };
}

// Centers this close are level: rounding puts a centered float up to half a
// pixel off the tiles it is centered over.
const LEVEL_TOLERANCE_PX = 1;

// The window whose center lies toward `direction` of `from`'s, the nearest
// along that axis and then across it. By centers, not borders: a float covers
// the tiles it is compared with.
export function nearestByCenter(
  from: WorkAreaRect,
  frames: readonly WindowFrame[],
  direction: Direction,
): MetaWindow | null {
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "right" || direction === "down" ? 1 : -1;
  let best: { window: MetaWindow; along: number; across: number } | null = null;
  for (const frame of frames) {
    const dx = frame.x + frame.width / 2 - (from.x + from.width / 2);
    const dy = frame.y + frame.height / 2 - (from.y + from.height / 2);
    const along = sign * (horizontal ? dx : dy);
    const across = Math.abs(horizontal ? dy : dx);
    if (along <= LEVEL_TOLERANCE_PX) continue;
    if (!best || along < best.along || (along === best.along && across < best.across)) {
      best = { window: frame.window, along, across };
    }
  }
  return best?.window ?? null;
}

// The window whose frame holds the center of `from`.
export function windowUnderCenter(from: WorkAreaRect, frames: readonly WindowFrame[]): MetaWindow | null {
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  const under = frames.find((f) => x >= f.x && x < f.x + f.width && y >= f.y && y < f.y + f.height);
  return under?.window ?? null;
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
