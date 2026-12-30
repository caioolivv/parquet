// SPDX-License-Identifier: GPL-3.0-or-later

import type { WorkAreaRect } from "./types.js";

// Where the thumbnails of focus mode's strip go along a side of the work area,
// and the tabs of a stack's strip along the top of its tile. Pure. Past
// `minShare` of their size the strip shows `capacity` thumbnails and scrolls,
// with an overflow mark at each end; `slots` are those shown, centered on the
// strip's length.

export interface StripSlotsInputs {
  strip: WorkAreaRect;
  // A strip along the left or right of what it serves runs top to bottom.
  vertical: boolean;
  // The strip's thickness left for the thumbnails themselves (an icon
  // hanging below a horizontal strip's thumbnails takes the rest).
  room: number;
  // The thumbnails' wanted thickness across the strip, before shrinking.
  size: number;
  // Thumbnails shrink to this share of `size`, and no further.
  minShare: number;
  // Between thumbnails, and between the slots and the overflow marks.
  gap: number;
  // How far each thumbnail's app icon hangs below it. Along a vertical
  // strip it hangs into the space before the next one, and the last one's
  // into the end of the strip.
  overhang: number;
  // The length along the strip of each overflow mark.
  markPx: number;
}

export interface StripSlots {
  slots: WorkAreaRect[];
  // How many thumbnails the strip shows at once: at least the count while
  // they all fit.
  capacity: number;
  // Where the overflow marks go, at either end of the slots, when not every
  // thumbnail fits; null when they do.
  marks: { before: WorkAreaRect; after: WorkAreaRect } | null;
}

export function stripSlots(inputs: StripSlotsInputs, count: number): StripSlots {
  const { strip, vertical, room, gap, markPx } = inputs;
  const overhang = Math.max(0, Math.trunc(inputs.overhang));
  const along = vertical ? strip.height : strip.width;
  const slots: WorkAreaRect[] = [];
  let capacity = count;
  let marks: StripSlots["marks"] = null;
  if (count <= 0) return { slots, capacity, marks };

  const step = gap + (vertical ? overhang : 0);
  const tail = vertical ? overhang : 0;
  const floor = Math.max(1, Math.min(room, Math.trunc(inputs.size * inputs.minShare)));
  let size = Math.min(room, Math.trunc((along - tail - (count - 1) * step) / count));
  if (size < floor) {
    // Too many to fit at the floor: as many as fit between the marks.
    size = floor;
    const length = along - 2 * (markPx + gap);
    capacity = Math.max(1, Math.min(count, Math.trunc((length - tail + step) / (size + step))));
  }
  const len = size;
  const shown = Math.min(count, capacity);
  const total = shown * len + (shown - 1) * step + tail;
  const start = (vertical ? strip.y : strip.x) + Math.trunc((along - total) / 2);
  const cross = (vertical ? strip.x : strip.y) + Math.trunc((room - size) / 2);
  for (let i = 0; i < shown; i += 1) {
    const at = start + i * (len + step);
    slots.push(
      vertical
        ? { x: cross, y: at, width: size, height: len }
        : { x: at, y: cross, width: len, height: size },
    );
  }
  if (shown < count) {
    const before = start - gap - markPx;
    const after = start + total + gap;
    const crossStart = vertical ? strip.x : strip.y;
    const mark = (at: number): WorkAreaRect =>
      vertical
        ? { x: crossStart, y: at, width: room, height: markPx }
        : { x: at, y: crossStart, width: markPx, height: room };
    marks = { before: mark(before), after: mark(after) };
  }
  return { slots, capacity, marks };
}

// The first thumbnail shown, kept where the strip can show `capacity` of
// `count` from it.
export function clampFirst(first: number, count: number, capacity: number): number {
  return Math.max(0, Math.min(Math.trunc(first), count - Math.max(1, capacity)));
}

// The first thumbnail shown once thumbnail `index` is brought into view,
// scrolling as little as possible.
export function revealFirst(first: number, index: number, count: number, capacity: number): number {
  const shown = Math.max(1, capacity);
  let next = first;
  if (index < first) next = index;
  else if (index >= first + shown) next = index - shown + 1;
  return clampFirst(next, count, capacity);
}

// A stack's strip never takes more than this share of its tile's height,
// so a short tile still leaves room for its window.
export const MAX_STACK_STRIP_SHARE = 1 / 3;

// Between a stack's tabs, where a separator is drawn, and between the tabs
// and the overflow marks.
export const STACK_TAB_GAP = 1;

// The length along a stack's strip of each overflow mark.
export const STACK_MARK_PX = 40;

// A stack's tabs share its strip down to this width, and no narrower: past
// it the strip scrolls.
export const STACK_MIN_TAB_WIDTH = 160;

// The height of a stack's tab bar.
export const STACK_TAB_HEIGHT = 36;

export interface StackLayoutInputs {
  // The stack's tile, gaps already applied.
  tile: WorkAreaRect;
  // The strip's height (STACK_TAB_HEIGHT): its tabs and the bar's padding.
  height: number;
  // The bar's padding around its tabs and marks.
  padding: number;
  // Between the strip and the windows below it.
  gap: number;
  // Tabs share the strip's length down to this width, and no narrower.
  minTabWidth: number;
  // The length along the strip of each overflow mark.
  markPx: number;
}

export interface StackLayout {
  // Where every member of the stack is placed, the one shown and the
  // hidden ones alike: the tile below the strip.
  window: WorkAreaRect;
  strip: WorkAreaRect;
  // One per tab shown, first to last.
  slots: WorkAreaRect[];
  // How many tabs the strip shows at once: at least the count while they
  // all fit.
  capacity: number;
  marks: StripSlots["marks"];
}

// `count` lengths, as equal as whole pixels allow, with `gap` between them,
// filling `length` from `start`.
function share(start: number, length: number, count: number, gap: number): Array<[number, number]> {
  const room = Math.max(count, length - (count - 1) * gap);
  const base = Math.trunc(room / count);
  const extra = room - base * count;
  const spans: Array<[number, number]> = [];
  let at = start;
  for (let i = 0; i < count; i += 1) {
    const width = base + (i < extra ? 1 : 0);
    spans.push([at, width]);
    at += width + gap;
  }
  return spans;
}

// The geometry of a stack of `count` windows: a bar of tabs along the top of
// the tile, and its windows in the rest, a gap below it. The tabs share the
// bar's whole length, inside its padding. Past `minTabWidth` each, the strip
// shows as many as fit between an overflow mark at each end and scrolls
// through the rest.
export function computeStackLayout(inputs: StackLayoutInputs, count: number): StackLayout {
  const { tile, gap, markPx } = inputs;
  const thickness = Math.max(
    1,
    Math.min(Math.trunc(inputs.height), Math.trunc(tile.height * MAX_STACK_STRIP_SHARE)),
  );
  const strip: WorkAreaRect = { x: tile.x, y: tile.y, width: tile.width, height: thickness };
  const height = Math.max(1, tile.height - thickness - gap);
  const window: WorkAreaRect = { x: tile.x, y: tile.y + tile.height - height, width: tile.width, height };
  if (count <= 0) return { window, strip, slots: [], capacity: 0, marks: null };

  const minWidth = Math.max(1, Math.trunc(inputs.minTabWidth));
  const pad = Math.max(0, Math.min(Math.trunc(inputs.padding), Math.trunc((thickness - 1) / 2)));
  const inner = {
    x: strip.x + pad,
    y: strip.y + pad,
    width: Math.max(1, strip.width - 2 * pad),
    height: thickness - 2 * pad,
  };
  const tab = (span: [number, number]): WorkAreaRect => ({
    x: span[0],
    y: inner.y,
    width: span[1],
    height: inner.height,
  });
  if (count * minWidth + (count - 1) * STACK_TAB_GAP <= inner.width) {
    return {
      window,
      strip,
      slots: share(inner.x, inner.width, count, STACK_TAB_GAP).map(tab),
      capacity: count,
      marks: null,
    };
  }
  const start = inner.x + markPx + STACK_TAB_GAP;
  const length = Math.max(1, inner.width - 2 * (markPx + STACK_TAB_GAP));
  const capacity = Math.max(
    1,
    Math.min(count, Math.trunc((length + STACK_TAB_GAP) / (minWidth + STACK_TAB_GAP))),
  );
  const mark = (x: number): WorkAreaRect => ({ x, y: inner.y, width: markPx, height: inner.height });
  return {
    window,
    strip,
    slots: share(start, length, capacity, STACK_TAB_GAP).map(tab),
    capacity,
    marks: { before: mark(inner.x), after: mark(inner.x + inner.width - markPx) },
  };
}

// A stack's bar moving with a window that does not fill its room: an inset
// that changed at once would swing the bar off the tile, so it goes from where
// it was to its tile as the window goes from where it was drawn to its frame.
// `room` is what the stack leaves its windows, which the bar is as wide as.
export interface BarFlight {
  window: { from: WorkAreaRect; to: WorkAreaRect };
  room: { from: WorkAreaRect; to: WorkAreaRect };
}

// The room as the bar draws it while the window is drawn at `drawn`. How far
// along the window is shows best on the side of it that has the furthest to go.
export function roomInFlight(flight: BarFlight, drawn: WorkAreaRect): WorkAreaRect {
  const { window, room } = flight;
  const sides = ["x", "y", "width", "height"] as const;
  const way = (side: (typeof sides)[number]): number => window.to[side] - window.from[side];
  const side = sides.reduce((a, b) => (Math.abs(way(b)) > Math.abs(way(a)) ? b : a));
  const gone = way(side) === 0 ? 1 : (drawn[side] - window.from[side]) / way(side);
  const p = Math.max(0, Math.min(1, gone));
  const at = (key: (typeof sides)[number]): number => room.from[key] + (room.to[key] - room.from[key]) * p;
  return { x: at("x"), y: at("y"), width: at("width"), height: at("height") };
}
