// SPDX-License-Identifier: GPL-3.0-or-later

import Mtk from "gi://Mtk";
import { withinPixel } from "../model/Rect.js";
import type { MetaWindow, WorkAreaRect } from "../model/types.js";

// Slack, per axis, when a window's size is compared with its target or with
// its client's minimum (see matchesTarget): absorbs rounding in the
// client-to-frame conversion and a client that settles a few pixels off.
// Matches WindowTransition's own landing tolerance.
const CLAMPED_LANDED_EPSILON_PX = 8;

// Always returns a plain object, never the Mtk.Rectangle Mutter hands back.
// That rectangle's x/y/width/height are GObject property getters on the
// prototype, so anything that copies it structurally — `{ ...rect }`, and
// every helper that does so downstream — silently produces an empty object.
// Copying here keeps that trap at the boundary instead of at each caller.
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

// `target` with its width and height raised to whatever minimum the client
// has declared, so callers reason about the geometry the window can actually
// take. Returns the target unchanged when Mutter has no minimum on record.
//
// get_min_size is in client coordinates, while everything here works in
// frame ones, so the minimum goes through client_rect_to_frame_rect first.
// Measured on GNOME Shell 51.2: a GTK client on Wayland reports a 1228x86
// minimum for a 1200px-wide frame (shadow margins, which the conversion
// removes), and a server-side-decorated X11 client reports 800x600 for an
// 800x639 frame (title bar, which it adds). Without the conversion a
// height-clamped X11 window never matches and its settle runs to the cap.
export function clampToMinSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
  const min = minFrameSize(window);
  return {
    x: target.x,
    y: target.y,
    width: Math.max(target.width, min.width),
    height: Math.max(target.height, min.height),
  };
}

// The target as far as the client's maximum size lets the window grow
// towards it. Only the spawn hold and the pixel correction read it:
// elsewhere Mutter's own clamp is left to show up as a commit (no
// max-limited client was seen fighting it).
export function clampToMaxSize(window: MetaWindow, target: WorkAreaRect): WorkAreaRect {
  const [known, maxWidth, maxHeight] = window.get_max_size();
  if (!known) return target;
  if (maxWidth <= 0 && maxHeight <= 0) return target;
  const max = window.client_rect_to_frame_rect(
    new Mtk.Rectangle({ x: 0, y: 0, width: Math.max(1, maxWidth), height: Math.max(1, maxHeight) }),
  );
  return {
    x: target.x,
    y: target.y,
    width: maxWidth > 0 ? Math.min(target.width, max.width) : target.width,
    height: maxHeight > 0 ? Math.min(target.height, max.height) : target.height,
  };
}

// Whether `current` is `target`, or (with `allowClamped`) as close to it as
// the client's minimum size lets the window get. A client with a minimum
// larger than the target refuses the rest, and Mutter then also shifts the
// window to keep it on screen, so a size the minimum explains counts wherever
// the window sits. Only once our move is out: a restored frame that merely
// happens to have that size can be anywhere, and would be left there.
//
// On a clamped axis the window must be larger than the target and no larger
// than its minimum frame size; on any other axis it must match the target.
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
