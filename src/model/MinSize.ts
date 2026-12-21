// SPDX-License-Identifier: GPL-3.0-or-later

import { membersOf, type SplitNode, type TreeNode } from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// How far a split's ratio may move before one of its sides is asked to be
// smaller than its windows can get. A client refuses a smaller tile (see
// docs/mutter.md, "Size and position changes"), so the resize paths bound the
// ratio by what the windows on each side can take.

// A window's minimum frame size, 0 on an axis without one.
export type MinFrameSize = (window: MetaWindow) => { width: number; height: number };

export interface RatioBounds {
  lo: number;
  hi: number;
}

// The smallest span, along `axis`, that `node`'s tile can have without any
// window in it being asked for less than its minimum. Spans are the un-gapped
// tile spans handed to applyGaps, so each constrained leaf also needs room for
// the gaps around it: `leafGap` (see ratioBounds).
//
// A split across `axis` stacks its children, so the larger minimum decides.
// A split along it lays them end to end at its own ratio, which a resize of an
// ancestor does not change: with ratio r the first child gets r of the span,
// the second 1 - r, so the span must let each share hold its minimum.
// `movable` names splits whose ratio the caller may change along with this one
// (see Refit): a same-axis split in it needs only both minimums end to end.
export function subtreeMinSpan(
  node: TreeNode,
  axis: SplitAxis,
  minSize: MinFrameSize,
  leafGap: number,
  movable?: ReadonlySet<SplitNode>,
): number {
  if (node.kind === "leaf") {
    // A stack's tile must fit whichever member is shown.
    const span = Math.max(
      ...membersOf(node).map((w) => {
        const min = minSize(w);
        return axis === "vertical" ? min.width : min.height;
      }),
    );
    return span > 0 ? span + leafGap : 0;
  }
  const first = subtreeMinSpan(node.first, axis, minSize, leafGap, movable);
  const second = subtreeMinSpan(node.second, axis, minSize, leafGap, movable);
  if (node.axis !== axis) return Math.max(first, second);
  if (movable?.has(node)) return first + second;
  const share = (min: number, fraction: number): number =>
    min <= 0 ? 0 : fraction <= 0 ? Infinity : Math.ceil(min / fraction);
  return Math.max(share(first, node.ratio), share(second, 1 - node.ratio));
}

// The range of ratios for `split`, whose tile spans `span` pixels along its
// own axis, that leaves both sides at least their minimum span. `lo > hi`
// means the windows do not fit the tile. `movable`: see subtreeMinSpan.
//
// The gap allowance is an upper bound on what applyGaps removes along one
// axis (at most ceil(gapInner / 2) per inner edge, gapOuter per outer edge):
// erring large stops a resize a few pixels early, erring small would squeeze
// a neighbor below its minimum.
export function ratioBounds(
  split: SplitNode,
  span: number,
  minSize: MinFrameSize,
  gapInner: number,
  gapOuter: number,
  movable?: ReadonlySet<SplitNode>,
): RatioBounds {
  if (span <= 0) return { lo: 0, hi: 1 };
  const leafGap = leafGapFor(gapInner, gapOuter);
  const firstMin = subtreeMinSpan(split.first, split.axis, minSize, leafGap, movable);
  const secondMin = subtreeMinSpan(split.second, split.axis, minSize, leafGap, movable);
  return { lo: firstMin / span, hi: 1 - secondMin / span };
}

// The room, along one axis, that applyGaps can take off a tile: at most
// ceil(gapInner / 2) or gapOuter on each side.
export function leafGapFor(gapInner: number, gapOuter: number): number {
  return 2 * Math.max(gapInner - Math.floor(gapInner / 2), gapOuter, 0);
}

// The ratio to use when a resize proposes `proposed` for a split at
// `current`: movement toward `hi` or `lo` stops there. A split already outside
// its bounds is never pulled back by a resize in the other direction (the key
// would read as moving the wrong way); it just cannot go further out. Returns
// `current` when nothing may move.
export function constrainRatio(current: number, proposed: number, bounds: RatioBounds): number {
  if (proposed > current) return Math.min(proposed, Math.max(bounds.hi, current));
  if (proposed < current) return Math.max(proposed, Math.min(bounds.lo, current));
  return current;
}

// The resize paths keep every ratio within these (Coordinator.resizeInDirection,
// DragController's tick), so a ratio set anywhere else should too, or the next
// resize would jump it there.
export const RATIO_MIN = 0.1;
export const RATIO_MAX = 0.9;

// The ratio closest to `ratio` within `bounds`: a plain clamp, for a split
// whose sides changed under it (a flip, a swap) rather than one being resized,
// unlike constrainRatio, which follows a resize's direction. Stays within
// RATIO_MIN..RATIO_MAX when the bounds allow it; returns `ratio` unchanged
// when no ratio fits (lo > hi).
export function clampRatio(ratio: number, bounds: RatioBounds): number {
  if (bounds.lo > bounds.hi) return ratio;
  const lo = Math.max(bounds.lo, RATIO_MIN);
  const hi = Math.min(bounds.hi, RATIO_MAX);
  if (lo <= hi) return Math.min(hi, Math.max(lo, ratio));
  return Math.min(bounds.hi, Math.max(bounds.lo, ratio));
}

// Where to send a tile's frame so that the window, raised to its minimum size,
// stays inside `area`. Drawn at its minimum, growing right and down from x and
// y, a window next to a monitor's far edge spills onto the next monitor (see
// docs/mutter.md, "Workspaces and monitors"). Shifting the frame back keeps
// it on its own monitor, over its neighbor: the lesser fault, and only when no
// split position fits every window.
//
// Only x and y change: the size stays the tile's, and Mutter applies the
// minimum itself. A frame that fits comes back unchanged; one wider or taller
// than `area` is pinned to its near edge.
export function containFrame<T extends WorkAreaRect>(
  frame: T,
  min: { width: number; height: number },
  area: WorkAreaRect,
): T {
  const along = (
    start: number,
    size: number,
    minimum: number,
    areaStart: number,
    areaSize: number,
  ): number => {
    const drawn = Math.max(size, minimum);
    const farthest = areaStart + areaSize - drawn;
    return Math.max(areaStart, Math.min(start, farthest));
  };
  const x = along(frame.x, frame.width, min.width, area.x, area.width);
  const y = along(frame.y, frame.height, min.height, area.y, area.height);
  if (x === frame.x && y === frame.y) return frame;
  return { ...frame, x, y };
}
