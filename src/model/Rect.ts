// SPDX-License-Identifier: GPL-3.0-or-later

import type { SplitAxis, WorkAreaRect } from "./types.js";

// Shared rectangle arithmetic for layout and placement, keeping pixel
// rounding and geometry comparisons consistent between them.

// The rect at whole pixels, with no negative size.
export function wholeRect(rect: WorkAreaRect): WorkAreaRect {
  return {
    x: Math.trunc(rect.x),
    y: Math.trunc(rect.y),
    width: Math.max(0, Math.trunc(rect.width)),
    height: Math.max(0, Math.trunc(rect.height)),
  };
}

// Splits a rect in two, side by side for "vertical" and one above the other
// for "horizontal", the first taking `ratio` of it. The first side gets
// round(ratio * span) pixels, the pixel Mutter's own resize lands on, so a
// drag-resize edge does not jitter. Each side keeps at least one pixel.
export function splitRect(rect: WorkAreaRect, axis: SplitAxis, ratio: number): [WorkAreaRect, WorkAreaRect] {
  const { x, y, width, height } = wholeRect(rect);
  if (axis === "vertical") {
    const first = firstSpan(width, ratio);
    return [
      { x, y, width: first, height },
      { x: x + first, y, width: width - first, height },
    ];
  }
  const first = firstSpan(height, ratio);
  return [
    { x, y, width, height: first },
    { x, y: y + first, width, height: height - first },
  ];
}

function firstSpan(span: number, ratio: number): number {
  if (span <= 1) return span;
  return Math.max(1, Math.min(span - 1, Math.round(ratio * span)));
}

// A rect as X geometry, "WxH+X+Y", for the log.
export function rectToString(rect: WorkAreaRect): string {
  return `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;
}

// The rect at whole pixels, at least one pixel each way: what a frame asked
// of Mutter becomes.
export function truncRect(rect: WorkAreaRect): WorkAreaRect {
  return {
    x: Math.trunc(rect.x),
    y: Math.trunc(rect.y),
    width: Math.max(1, Math.trunc(rect.width)),
    height: Math.max(1, Math.trunc(rect.height)),
  };
}

// `rect` no larger than `max` on each axis, in the middle of the room it leaves.
// An axis of `max` that is 0 has no limit.
export function centerAtMost(rect: WorkAreaRect, max: { width: number; height: number }): WorkAreaRect {
  const width = max.width > 0 ? Math.min(rect.width, max.width) : rect.width;
  const height = max.height > 0 ? Math.min(rect.height, max.height) : rect.height;
  return {
    x: rect.x + Math.trunc((rect.width - width) / 2),
    y: rect.y + Math.trunc((rect.height - height) / 2),
    width,
    height,
  };
}

export function sameRect(a: WorkAreaRect | null, b: WorkAreaRect): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// Whether `current`, a frame Mutter reports, is `next` give or take a pixel
// each way: too small a change to animate or to wait for. Without this slack
// every relayout would animate every window whose frame is off by a pixel
// (see docs/mutter.md, "Size and position changes").
export function withinPixel(current: WorkAreaRect, next: WorkAreaRect): boolean {
  return (
    Math.abs(current.x - Math.trunc(next.x)) <= 1 &&
    Math.abs(current.y - Math.trunc(next.y)) <= 1 &&
    Math.abs(current.width - Math.trunc(next.width)) <= 1 &&
    Math.abs(current.height - Math.trunc(next.height)) <= 1
  );
}

// Whether `rect` is nearer `a` than `b`, by the side each is furthest off on.
export function nearer(rect: WorkAreaRect, a: WorkAreaRect, b: WorkAreaRect): boolean {
  const off = (to: WorkAreaRect): number =>
    Math.max(
      Math.abs(rect.x - to.x),
      Math.abs(rect.y - to.y),
      Math.abs(rect.width - to.width),
      Math.abs(rect.height - to.height),
    );
  return off(a) < off(b);
}

// Minimum size change, in pixels on either axis, worth animating with a
// snapshot transition rather than a plain slide.
const SIZE_CHANGE_MIN_PX = 8;

// Whether a size change is worth a snapshot: a few pixels of gap rounding
// should not buy one for every window on the monitor at every relayout.
export function isSizeChange(
  current: { width: number; height: number },
  next: { width: number; height: number },
): boolean {
  return (
    Math.abs(current.width - next.width) > SIZE_CHANGE_MIN_PX ||
    Math.abs(current.height - next.height) > SIZE_CHANGE_MIN_PX
  );
}
