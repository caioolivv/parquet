// SPDX-License-Identifier: GPL-3.0-or-later

import { Coordinate } from "./Coordinate.js";
import type {
  MetaWindow,
  SplitAxis,
  WindowFrame,
  WorkAreaRect,
} from "./types.js";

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
    const flushR = Math.abs((f.x + f.width) - waRight) <= TOL;
    const flushB = Math.abs((f.y + f.height) - waBottom) <= TOL;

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

export type AxisStrategy = (
  rect: Coordinate,
  depth: number,
  rootAxis: SplitAxis,
) => SplitAxis;

const depthAlternating: AxisStrategy = (_rect, depth, rootAxis) =>
  depth % 2 === 0
    ? rootAxis
    : rootAxis === "vertical"
      ? "horizontal"
      : "vertical";

export class LayoutEngine {
  private readonly chooseAxis: AxisStrategy;

  constructor(chooseAxis: AxisStrategy = depthAlternating) {
    this.chooseAxis = chooseAxis;
  }

  calculateFrames(
    windows: MetaWindow[],
    workArea: WorkAreaRect,
  ): WindowFrame[] {
    if (windows.length === 0) {
      return [];
    }

    const root = Coordinate.fromRect(workArea);
    const rootAxis: SplitAxis =
      root.width >= root.height ? "vertical" : "horizontal";
    const frames: WindowFrame[] = [];

    const assign = (
      start: number,
      end: number,
      rect: Coordinate,
      depth: number,
    ): void => {
      const count = end - start;
      if (count <= 0) {
        return;
      }

      if (count === 1) {
        const target = rect.toRect();
        frames.push({
          window: windows[start],
          x: target.x,
          y: target.y,
          width: target.width,
          height: target.height,
        });
        return;
      }

      const axis = this.chooseAxis(rect, depth, rootAxis);
      // Assign fewer windows to the first sub-rect so the second (larger)
      // group grows on the opposite axis rather than crowding the first side.
      const firstCount = Math.floor(count / 2);
      // Always split 50/50 in pixels so tiles remain equal regardless of
      // how many windows each side holds.
      const [firstRect, secondRect] = rect.splitByCounts(axis, 1, 2);

      assign(start, start + firstCount, firstRect, depth + 1);
      assign(start + firstCount, end, secondRect, depth + 1);
    };

    assign(0, windows.length, root, 0);
    return frames;
  }
}
