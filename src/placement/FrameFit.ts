// SPDX-License-Identifier: GPL-3.0-or-later

import Mtk from "gi://Mtk";

import { centerAtMost, truncRect, withinPixel } from "../model/Rect.js";
import type { MetaWindow, WorkAreaRect } from "../model/types.js";

// Translates Mutter's frame and size constraints into the geometry used
// by placement, so target checks account for what clients can accept.

// Slack, per axis, when a window's size is compared with its target or with
// its client's minimum (see matchesTarget): absorbs rounding in the
// client-to-frame conversion and a client that settles a few pixels off.
// Matches WindowTransition's own landing tolerance.
const CLAMPED_LANDED_EPSILON_PX = 8;

// A plain object, never the Mtk.Rectangle Mutter hands back, so no caller
// meets the structural-copy trap. See docs/mutter.md, "Window properties".
export function readFrame(window: MetaWindow): WorkAreaRect {
  const rect = window.get_frame_rect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

export function isMaximized(window: MetaWindow): boolean {
  return Boolean(window.maximized_horizontally || window.maximized_vertically);
}

// The smallest frame the window's client accepts, in frame coordinates, 0 on
// an axis without a declared minimum. See clampToMinSize for the conversion.
// Also read by the resize paths, which bound split ratios by it.
export function minFrameSize(window: MetaWindow): { width: number; height: number } {
  const [known, ...min] = window.get_min_size();
  if (!known) return { width: 0, height: 0 };
  let [minWidth, minHeight] = min;
  if (minWidth > 0 || minHeight > 0) {
    // An axis without a minimum (0) stays 0 rather than picking up the
    // decoration size.
    const frame = window.client_rect_to_frame_rect(
      new Mtk.Rectangle({ x: 0, y: 0, width: Math.max(1, minWidth), height: Math.max(1, minHeight) }),
    );
    if (minWidth > 0) minWidth = frame.width;
    if (minHeight > 0) minHeight = frame.height;
  }
  return { width: Math.max(0, minWidth), height: Math.max(0, minHeight) };
}

// `target` with its width and height raised to the client's declared minimum,
// so callers reason about the geometry the window can actually take.
// get_min_size is in client coordinates, so it goes through
// client_rect_to_frame_rect first (see docs/mutter.md, "Window properties");
// otherwise a height-clamped X11 window never matches.
export function clampToMinSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
  const min = minFrameSize(window);
  return {
    x: target.x,
    y: target.y,
    width: Math.max(target.width, min.width),
    height: Math.max(target.height, min.height),
  };
}

// The largest frame the window's client accepts, 0 on an axis without a limit.
export function maxFrameSize(window: MetaWindow): { width: number; height: number } {
  const [known, width, height] = window.get_max_size();
  if (!known || (width <= 0 && height <= 0)) return { width: 0, height: 0 };
  const max = window.client_rect_to_frame_rect(
    new Mtk.Rectangle({ x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) }),
  );
  return { width: width > 0 ? max.width : 0, height: height > 0 ? max.height : 0 };
}

// The target as far as the client's maximum size lets the window grow
// towards it, from the same corner. A tiled window's target is within that
// size already (see centerInTile), unless the client declared it since.
export function clampToMaxSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
  const { width, height } = centerAtMost(target, maxFrameSize(window));
  return { x: target.x, y: target.y, width, height };
}

// Where a window goes in the room its tile has for it: all of it, or the
// middle on an axis its client's maximum size does not let it fill.
export function centerInTile(window: MetaWindow, tile: WorkAreaRect): WorkAreaRect {
  return centerAtMost(truncRect(tile), maxFrameSize(window));
}

// Whether `current` is `target`, or (with `allowClamped`) as close as the
// client's minimum size lets it get. Mutter also shifts a clamped window, so a
// size the minimum explains counts wherever the window sits, but only once our
// move is out: a restored frame that merely has that size can be anywhere. A
// clamped axis must exceed the target and not exceed the minimum frame size.
export function matchesTarget(
  window: MetaWindow,
  current: WorkAreaRect,
  target: WorkAreaRect,
  allowClamped: boolean,
): boolean {
  if (withinPixel(current, target)) return true;
  if (!allowClamped) return false;
  const reachable = clampToMinSize(window, target);
  if (reachable.width <= target.width && reachable.height <= target.height) return false;
  const axisLanded = (now: number, wanted: number, minimum: number): boolean =>
    minimum > wanted
      ? now > wanted && now <= minimum + CLAMPED_LANDED_EPSILON_PX
      : Math.abs(now - wanted) <= CLAMPED_LANDED_EPSILON_PX;
  return (
    axisLanded(current.width, target.width, reachable.width) &&
    axisLanded(current.height, target.height, reachable.height)
  );
}
