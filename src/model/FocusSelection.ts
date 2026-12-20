// SPDX-License-Identifier: GPL-3.0-or-later

import type { FocusSide } from "./FocusLayout.js";
import type { Direction } from "./LayoutTree.js";
import type { WorkAreaRect } from "./types.js";

// Keyboard selection of focus mode's thumbnails (PR-57c), as pure geometry
// so the unit tests can reach it. The strip is one row of slots along one
// side; the focus key pointing at it starts a selection, the keys along it
// walk the slots (stopping at the ends), and the key pointing back at the
// centred window ends the selection.

const TOWARD: Record<FocusSide, Direction> = { left: "left", right: "right", top: "up", bottom: "down" };
const BACK: Record<FocusSide, Direction> = { left: "right", right: "left", top: "down", bottom: "up" };

// The focus key that points from the centred window at the strip.
export function towardStrip(side: FocusSide): Direction {
  return TOWARD[side];
}

// The focus key that points from the strip back at the centred window.
export function awayFromStrip(side: FocusSide): Direction {
  return BACK[side];
}

// The way `direction` walks along the strip: -1 toward the first slot, 1
// toward the last, 0 across it.
export function alongStrip(side: FocusSide, direction: Direction): -1 | 0 | 1 {
  const vertical = side === "left" || side === "right";
  if (vertical) return direction === "up" ? -1 : direction === "down" ? 1 : 0;
  return direction === "left" ? -1 : direction === "right" ? 1 : 0;
}

// The slot whose centre is nearest the centred window's centre, measured
// along the strip. Of two at the same distance (an even count), the first:
// within a pixel, since the slots and the window are rounded separately.
export function nearestSlot(side: FocusSide, slots: readonly WorkAreaRect[], centred: WorkAreaRect): number {
  const vertical = side === "left" || side === "right";
  const mid = (r: WorkAreaRect): number => (vertical ? r.y + r.height / 2 : r.x + r.width / 2);
  const target = mid(centred);
  let best = -1;
  let bestDistance = Infinity;
  slots.forEach((slot, i) => {
    const d = Math.abs(mid(slot) - target);
    if (d < bestDistance - 1) {
      best = i;
      bestDistance = d;
    }
  });
  return best;
}

export type SelectionStep = { kind: "select"; index: number } | { kind: "end" } | { kind: "none" };

// What a focus key does while slot `index` of `count` is selected.
export function step(side: FocusSide, index: number, count: number, direction: Direction): SelectionStep {
  if (direction === BACK[side]) return { kind: "end" };
  const along = alongStrip(side, direction);
  if (along === 0) return { kind: "none" };
  const next = Math.max(0, Math.min(count - 1, index + along));
  return next === index ? { kind: "none" } : { kind: "select", index: next };
}
