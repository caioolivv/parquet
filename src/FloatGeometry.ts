import type { WorkAreaRect } from "./types.js";

// Absolute floor for a floated window, in pixels. This is a guard against
// degenerate work areas and nonsense captures, not a size policy: on any real
// monitor the fraction fallback clears it comfortably. Not a tunable.
const MIN_FLOAT_SIZE_PX = 200;

// A capture is rejected as "natural" if it covers this much of either work-area
// axis — that is a maximized or near-full-screen window, not an app's preferred
// size, and centering it would be a no-op.
const NATURAL_MAX_FRACTION = 0.9;

// ±2px: the same kind of slack as LayoutApplier.isEqual, one pixel wider
// because a float's geometry survives a round trip through the client (which
// may round to a cell/character grid) rather than being re-read immediately.
const MOVED_TOLERANCE_PX = 2;

export interface FloatFrameInputs {
  workArea: WorkAreaRect;
  // The window's frame as captured at spawn, before we ever tiled it, or null
  // when we have no capture for it (adopted at enable(), spawned maximized).
  //
  // Deliberately an input rather than something this module sources: if a
  // runtime probe later shows Meta.Window exposes real size hints on this
  // Mutter, a hints-based source drops in behind this field without touching
  // the geometry math below.
  natural: WorkAreaRect | null;
  // Fraction of the work area to use when `natural` is absent or unusable.
  fraction: number;
}

export type FloatFrameSource = "natural" | "fraction";

export interface FloatFrameResult {
  rect: WorkAreaRect;
  source: FloatFrameSource;
}

// Picks the size and position a window should take when it is floated: the
// app's own spawn size when we have a usable one, otherwise a fraction of the
// work area — centered either way, on the work area it is given.
export function computeFloatFrame(inputs: FloatFrameInputs): FloatFrameResult {
  const { workArea, natural, fraction } = inputs;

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

  width = clamp(Math.trunc(width), workArea.width);
  height = clamp(Math.trunc(height), workArea.height);

  return {
    rect: {
      x: workArea.x + Math.trunc((workArea.width - width) / 2),
      y: workArea.y + Math.trunc((workArea.height - height) / 2),
      width,
      height,
    },
    source,
  };
}

// True when two rects are the same to within a couple of pixels. Used to decide
// whether the user has moved a floating window away from where we placed it.
export function rectsRoughlyEqual(a: WorkAreaRect, b: WorkAreaRect): boolean {
  return (
    Math.abs(a.x - b.x) <= MOVED_TOLERANCE_PX &&
    Math.abs(a.y - b.y) <= MOVED_TOLERANCE_PX &&
    Math.abs(a.width - b.width) <= MOVED_TOLERANCE_PX &&
    Math.abs(a.height - b.height) <= MOVED_TOLERANCE_PX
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
