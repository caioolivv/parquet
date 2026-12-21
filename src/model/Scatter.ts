// SPDX-License-Identifier: GPL-3.0-or-later

// Where windows go when tiling is turned off: the first in the middle
// of the area, the others around it on its diagonals, further out with every
// four.
//
// Pure: no gi:// imports, so it is unit-tested under Node.

import type { WorkAreaRect } from "./types.js";

export type Size = { width: number; height: number };

// How far each ring sits from the center, as a share of the area.
const STEP_X = 0.14;
const STEP_Y = 0.11;

// Opposite corners one after the other, so two or three windows already sit on
// both sides of the middle one.
const CORNERS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
];

// One rect per size, in order: the first is centered. Each keeps its size, cut
// to the area, and lies within it.
export function scatterRects(area: WorkAreaRect, sizes: readonly Size[]): WorkAreaRect[] {
  return sizes.map((size, index) => {
    const width = Math.min(area.width, Math.trunc(size.width));
    const height = Math.min(area.height, Math.trunc(size.height));
    let x = area.x + Math.trunc((area.width - width) / 2);
    let y = area.y + Math.trunc((area.height - height) / 2);
    if (index > 0) {
      const [dx, dy] = CORNERS[(index - 1) % CORNERS.length];
      const ring = Math.floor((index - 1) / CORNERS.length) + 1;
      x += Math.trunc(dx * ring * STEP_X * area.width);
      y += Math.trunc(dy * ring * STEP_Y * area.height);
    }
    return {
      x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
      width,
      height,
    };
  });
}
