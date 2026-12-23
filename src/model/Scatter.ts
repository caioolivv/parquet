// SPDX-License-Identifier: GPL-3.0-or-later

// Where windows go when tiling is turned off: the first in the middle
// of the area, the others around it on its diagonals, further out with every
// four.
//
// Pure: no gi:// imports, so it is unit-tested under Node.

import { isStillAtPlacement } from "./FloatGeometry.js";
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

// The rect of slot `index` for a window of `size`: slot 0 is centered. It
// keeps its size, cut to the area, and lies within it.
function scatterSlot(area: WorkAreaRect, size: Size, index: number): WorkAreaRect {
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
}

// One rect per size, in order, each in the next slot.
export function scatterRects(area: WorkAreaRect, sizes: readonly Size[]): WorkAreaRect[] {
  return sizes.map((size, index) => scatterSlot(area, size, index));
}

// The first slot for a window of `size` that none of `others` sits at. Each
// holds one, the nearest the center it could have been put in: far rings are
// cut to the same corners.
export function freeSlot(area: WorkAreaRect, size: Size, others: readonly WorkAreaRect[]): WorkAreaRect {
  const indices = [...Array(others.length * CORNERS.length + 1).keys()];
  const held = new Set(
    others.map((other) =>
      indices.find((index) => isStillAtPlacement(scatterSlot(area, other, index), other)),
    ),
  );
  let index = 0;
  while (held.has(index)) index++;
  return scatterSlot(area, size, index);
}
