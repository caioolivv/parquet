// SPDX-License-Identifier: GPL-3.0-or-later

import type { WorkAreaRect } from "./types.js";

// Where the thumbnails of focus mode's strip go, along a side of the work
// area (PR-57). Pure, so the unit tests can reach it.
//
// Thumbnails shrink to fit the strip down to `minShare` of their size, and no
// further: past that, the strip shows `capacity` of them and scrolls through
// the rest, with an overflow mark at each end. `slots` are those shown, first
// to last, centred on the strip's length.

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
    slots.push(vertical
      ? { x: cross, y: at, width: size, height: len }
      : { x: at, y: cross, width: len, height: size });
  }
  if (shown < count) {
    const before = start - gap - markPx;
    const after = start + total + gap;
    const crossStart = vertical ? strip.x : strip.y;
    const mark = (at: number): WorkAreaRect => vertical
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
