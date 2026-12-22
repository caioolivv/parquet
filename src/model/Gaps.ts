// SPDX-License-Identifier: GPL-3.0-or-later

import type { WindowFrame, WorkAreaRect } from "./types.js";

// Insets tile frames for the configured inner and outer gaps, keeping
// odd-pixel gaps consistent across shared tile edges.

export function applyGaps(
  frames: WindowFrame[],
  workArea: WorkAreaRect,
  gapInner: number,
  gapOuter: number,
): WindowFrame[] {
  if (gapInner <= 0 && gapOuter <= 0) return frames;
  // Left/top sides get floor(gapInner/2); right/bottom get ceil. Across any
  // internal boundary: floor + ceil = gapInner exactly, even for odd values.
  const floorHalf = Math.floor(gapInner / 2);
  const ceilHalf = gapInner - floorHalf;
  const TOL = 1;
  const waRight = workArea.x + workArea.width;
  const waBottom = workArea.y + workArea.height;

  return frames.map((f) => {
    const flushL = Math.abs(f.x - workArea.x) <= TOL;
    const flushT = Math.abs(f.y - workArea.y) <= TOL;
    const flushR = Math.abs(f.x + f.width - waRight) <= TOL;
    const flushB = Math.abs(f.y + f.height - waBottom) <= TOL;

    const insetL = flushL ? gapOuter : floorHalf;
    const insetT = flushT ? gapOuter : floorHalf;
    const insetR = flushR ? gapOuter : ceilHalf;
    const insetB = flushB ? gapOuter : ceilHalf;

    return {
      window: f.window,
      x: Math.trunc(f.x + insetL),
      y: Math.trunc(f.y + insetT),
      width: Math.max(0, Math.trunc(f.width - insetL - insetR)),
      height: Math.max(0, Math.trunc(f.height - insetT - insetB)),
    };
  });
}
