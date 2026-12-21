// SPDX-License-Identifier: GPL-3.0-or-later

import { stripSlots } from "./StripLayout.js";
import type { WorkAreaRect } from "./types.js";

export { clampFirst, revealFirst } from "./StripLayout.js";

// Geometry of focus mode for one (workspace, monitor): a strip of square
// thumbnails along one side of the work area, and the centered window in the
// rest. Pure; FocusMode turns the slots into clones. The thumbnails' windows
// are hidden at a square frame (`hidden`) so each app draws itself square;
// past `capacity` thumbnails the strip scrolls.

export type FocusSide = "left" | "right" | "top" | "bottom";

export const FOCUS_SIDES: readonly FocusSide[] = ["left", "right", "top", "bottom"];

// The strip never takes more than this share of the work area across it, so a
// large thumbnail size on a small monitor still leaves room for the window.
export const MAX_STRIP_SHARE = 1 / 3;

// Thumbnails shrink to fit the strip down to this share of the thumbnail
// size, and no further: past that, the strip shows as many as fit and
// scrolls through the rest.
export const MIN_THUMBNAIL_SHARE = 1 / 2;

// The length along the strip of each overflow mark, the "+N" telling how many
// thumbnails are scrolled out of sight beyond that end.
export const OVERFLOW_MARK_PX = 36;

export interface FocusLayoutInputs {
  // The work area, already inset by the outer gap.
  area: WorkAreaRect;
  side: FocusSide;
  // The thumbnails' size, in pixels: the strip's thickness, and each square's
  // side while they all fit along it.
  thumbnailSize: number;
  // Share of the rest of the area (beside the strip) the centered window
  // takes, on each axis.
  fraction: number;
  // Between the strip and the rest, and between thumbnails.
  gap: number;
  // How far each thumbnail's app icon hangs below its square. Reserved under
  // every square, so an icon covers neither the next thumbnail nor the edge
  // of the work area.
  iconOverhang?: number;
}

export interface FocusLayout {
  strip: WorkAreaRect;
  centered: WorkAreaRect;
  // The square frame every hidden window is given, centered on `centered`.
  hidden: WorkAreaRect;
  // One square per thumbnail shown, along the strip, centered on its length:
  // every thumbnail while they fit, `capacity` of them when they do not.
  slots: WorkAreaRect[];
  // How many thumbnails the strip shows at once: at least the count while
  // they all fit.
  capacity: number;
  // Where the overflow marks go, at either end of the slots, when not every
  // thumbnail fits; null when they do.
  marks: { before: WorkAreaRect; after: WorkAreaRect } | null;
}

export function computeFocusLayout(inputs: FocusLayoutInputs, count: number): FocusLayout {
  const { area, side, gap } = inputs;
  const overhang = Math.max(0, Math.trunc(inputs.iconOverhang ?? 0));
  const vertical = side === "left" || side === "right";
  const across = vertical ? area.width : area.height;
  // Across a horizontal strip, the icons hang below the squares inside it.
  const wanted = Math.trunc(inputs.thumbnailSize) + (vertical ? 0 : overhang);
  const thickness = Math.max(1, Math.min(wanted, Math.trunc(across * MAX_STRIP_SHARE)));
  const room = Math.max(1, thickness - (vertical ? 0 : overhang));

  const strip: WorkAreaRect = {
    left: { x: area.x, y: area.y, width: thickness, height: area.height },
    right: { x: area.x + area.width - thickness, y: area.y, width: thickness, height: area.height },
    top: { x: area.x, y: area.y, width: area.width, height: thickness },
    bottom: { x: area.x, y: area.y + area.height - thickness, width: area.width, height: thickness },
  }[side];

  const taken = thickness + gap;
  const rest: WorkAreaRect = {
    left: { x: area.x + taken, y: area.y, width: area.width - taken, height: area.height },
    right: { x: area.x, y: area.y, width: area.width - taken, height: area.height },
    top: { x: area.x, y: area.y + taken, width: area.width, height: area.height - taken },
    bottom: { x: area.x, y: area.y, width: area.width, height: area.height - taken },
  }[side];

  const centered = centerIn(rest, inputs.fraction);
  const square = Math.min(centered.width, centered.height);
  const hidden: WorkAreaRect = {
    x: centered.x + Math.trunc((centered.width - square) / 2),
    y: centered.y + Math.trunc((centered.height - square) / 2),
    width: square,
    height: square,
  };

  const { slots, capacity, marks } = stripSlots(
    {
      strip,
      vertical,
      room,
      size: inputs.thumbnailSize,
      minShare: MIN_THUMBNAIL_SHARE,
      gap,
      overhang,
      markPx: OVERFLOW_MARK_PX,
    },
    count,
  );
  return { strip, centered, hidden, slots, capacity, marks };
}

// `fraction` of `rest` on each axis, never under half of it, centered.
function centerIn(rest: WorkAreaRect, fraction: number): WorkAreaRect {
  const f = Math.min(1, Math.max(0.5, fraction));
  const width = Math.max(1, Math.trunc(rest.width * f));
  const height = Math.max(1, Math.trunc(rest.height * f));
  return {
    x: rest.x + Math.trunc((rest.width - width) / 2),
    y: rest.y + Math.trunc((rest.height - height) / 2),
    width,
    height,
  };
}

export function parseFocusSide(value: string | undefined): FocusSide {
  return (FOCUS_SIDES as readonly string[]).includes(value ?? "") ? (value as FocusSide) : "right";
}
