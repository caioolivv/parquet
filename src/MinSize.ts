// SPDX-License-Identifier: GPL-3.0-or-later

import { membersOf, type SplitNode, type TreeNode } from "./LayoutTree.js";
import type { MetaWindow, SplitAxis, WorkAreaRect } from "./types.js";

// How far a split's ratio may move before one of its sides is asked to be
// smaller than its windows can get (PR-36).
//
// A client with a minimum size refuses any tile smaller than that, so a ratio
// that keeps moving past it does not shrink the neighbour any further: it
// only grows the other side over it, and pushes the neighbour along the axis
// until it overflows the monitor (and, on a multi-monitor setup, is re-homed
// onto the next one). The resize paths therefore bound the ratio by what the
// windows on each side can actually take.

// A window's minimum frame size, 0 on an axis without one.
export type MinFrameSize = (window: MetaWindow) => { width: number; height: number };

export interface RatioBounds {
  lo: number;
  hi: number;
}

// The smallest span, along `axis`, that `node`'s tile can have without any
// window in it being asked for less than its minimum. Spans here are the
// un-gapped tile spans the tree hands to applyGaps, so each constrained leaf
// also needs room for the gaps around it: `leafGap` is the most applyGaps can
// take off a tile along one axis (see ratioBounds).
//
// A split across `axis` stacks its children, so the larger minimum decides.
// A split along it lays them end to end, but at its *own* ratio, which a
// resize of an ancestor does not change: with ratio r, the first child gets r
// of the span and the second 1 - r, so the span must be large enough for
// each child's share to hold its minimum. Merely adding the two minimums
// would let the child with the smaller share be squeezed below its minimum
// (w4 in dwindle's w1 | (w2 / (w3 | w4)) when w1 grows).
//
// Drag-resize's companion split is the one exception: its ratio *is* changed
// alongside the outer one, so that its far child keeps a fixed pixel width,
// and its side has to be bounded differently (see DragController's
// buildLockedSession). The share formula is far off there, in both
// directions, not merely conservative.
//
// `movable` names splits whose ratio the caller is free to change along with
// this one (PR-55's refit). A same-axis split in it needs only room for both
// sides' minimums, laid end to end, since its ratio can then be set to fit
// them.
export function subtreeMinSpan(
  node: TreeNode,
  axis: SplitAxis,
  minSize: MinFrameSize,
  leafGap: number,
  movable?: ReadonlySet<SplitNode>,
): number {
  if (node.kind === "leaf") {
    // A stack's tile must fit whichever member is shown (PR-39).
    const span = Math.max(...membersOf(node).map((w) => {
      const min = minSize(w);
      return axis === "vertical" ? min.width : min.height;
    }));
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
// own axis, that leaves both sides at least their minimum span.
// `lo > hi` means no ratio fits both sides: the windows do not fit the tile.
// `movable`: see subtreeMinSpan.
//
// The gap allowance is an upper bound on what applyGaps removes from a tile
// along one axis: an inner edge loses at most ceil(gapInner / 2), an edge on
// the work area loses gapOuter. Erring large only stops a resize a few pixels
// early; erring small would let a neighbour be squeezed below its minimum.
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

// The ratio to use when a resize proposes `proposed` for a split currently at
// `current`. Movement toward `hi` stops at `hi`, movement toward `lo` stops at
// `lo`. A split already outside its bounds (a window opened into a tile too
// small for it) is never pulled back by a resize in the other direction, which
// would make the key read as moving the wrong way; it simply cannot go further
// out. Returns `current` when nothing may move.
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
// whose sides have changed under it (an orientation flip, a swap) rather than
// one being resized. Not constrainRatio, which follows a resize's direction
// and leaves a ratio that nothing is moving where it is, even out of bounds.
// Stays within RATIO_MIN..RATIO_MAX when the bounds allow it. Returns `ratio`
// unchanged when no ratio fits (lo > hi): the caller has to decide what that
// means.
export function clampRatio(ratio: number, bounds: RatioBounds): number {
  if (bounds.lo > bounds.hi) return ratio;
  const lo = Math.max(bounds.lo, RATIO_MIN);
  const hi = Math.min(bounds.hi, RATIO_MAX);
  if (lo <= hi) return Math.min(hi, Math.max(lo, ratio));
  return Math.min(bounds.hi, Math.max(bounds.lo, ratio));
}

// Where to send a tile's frame so that the window, raised to its minimum size,
// stays inside `area` (PR-35). A window whose minimum does not fit its tile
// is drawn at that minimum, growing right and down from the frame's x and y.
// Next to the far edge of a monitor that spilled the window onto the next
// monitor, where it could be re-homed by notify::main-monitor. Shifting the
// frame back by the excess keeps it on its own monitor, over its neighbour
// instead: the overlap is the lesser fault, and it only happens when no split
// position fits every window (insertion re-fits the splits first).
//
// Only x and y change. The size stays the tile's, so the layout keeps asking
// for the tile it computed and Mutter applies the minimum itself, as before.
// A frame whose raised size fits where it is comes back unchanged. One wider
// or taller than `area` itself is pinned to its near edge.
export function containFrame<T extends WorkAreaRect>(
  frame: T,
  min: { width: number; height: number },
  area: WorkAreaRect,
): T {
  const along = (start: number, size: number, minimum: number, areaStart: number, areaSize: number): number => {
    const drawn = Math.max(size, minimum);
    const farthest = areaStart + areaSize - drawn;
    return Math.max(areaStart, Math.min(start, farthest));
  };
  const x = along(frame.x, frame.width, min.width, area.x, area.width);
  const y = along(frame.y, frame.height, min.height, area.y, area.height);
  if (x === frame.x && y === frame.y) return frame;
  return { ...frame, x, y };
}
