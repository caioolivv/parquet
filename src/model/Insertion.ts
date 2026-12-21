// SPDX-License-Identifier: GPL-3.0-or-later

import type { Direction } from "./LayoutTree.js";
import type { SplitAxis, WindowFrame, WorkAreaRect } from "./types.js";

// How far apart, in pixels, two frames' edges across the move may be and
// still count as the same extent.
export const PERP_TOL = 16;

export interface Insertion {
  axis: SplitAxis;
  place: "before" | "after";
}

// A frame's extent across the move's axis: its top and bottom for a
// horizontal move, its left and right for a vertical one.
interface Extent {
  start: number;
  end: number;
}

function perpExtent(frame: WindowFrame, horizontal: boolean): Extent {
  return horizontal
    ? { start: frame.y, end: frame.y + frame.height }
    : { start: frame.x, end: frame.x + frame.width };
}

// The same extent as a fraction of the work area's own span: 0 at its near
// edge, 1 at its far edge.
function relativeTo(extent: Extent, area: WorkAreaRect, horizontal: boolean): Extent {
  const origin = horizontal ? area.y : area.x;
  const span = Math.max(1, horizontal ? area.height : area.width);
  return { start: (extent.start - origin) / span, end: (extent.end - origin) / span };
}

function sameArea(a: WorkAreaRect, b: WorkAreaRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// Chooses how to split the target's tile when the moved window is inserted
// next to it. If source and target cover the same extent across the move
// (within PERP_TOL), the split is perpendicular to the move, with the moved
// window on the side it came from. Otherwise (the target is taller, or
// offset), the split runs along the move and the moved window takes the half
// nearer its own centre.
//
// Frames are in absolute coordinates, which compare directly only within one
// monitor. When the source comes from another monitor, pass both monitors'
// work areas: each extent is then compared as a fraction of its own work
// area, so a window that fills its monitor's height matches one that fills
// the other's, whatever the top bar, resolution or offset (PR-61). The
// tolerance is PERP_TOL in the smaller monitor's pixels, so it is never
// looser than the same-monitor rule there; on the larger monitor it is
// proportionally more (about 21px for 1440 next to 1080). Tiles are judged
// against their own monitor on purpose: on top-aligned monitors of different
// heights, a full-height window entering next to a tile covering the top
// three quarters of a taller monitor is stacked, though both span the same
// pixels, because that tile is only part of its monitor. Any directional
// cross-monitor insertion should go through here. A move with no direction
// (a window Mutter or its app moved) is placed from where it landed instead
// (LayoutModel.insertAt).
export function chooseInsertion(
  direction: Direction,
  src: WindowFrame,
  tgt: WindowFrame,
  srcArea?: WorkAreaRect,
  tgtArea?: WorkAreaRect,
): Insertion {
  const horizontal = direction === "left" || direction === "right";

  let s = perpExtent(src, horizontal);
  let t = perpExtent(tgt, horizontal);
  let tol = PERP_TOL;
  if (srcArea && tgtArea && !sameArea(srcArea, tgtArea)) {
    s = relativeTo(s, srcArea, horizontal);
    t = relativeTo(t, tgtArea, horizontal);
    const srcSpan = horizontal ? srcArea.height : srcArea.width;
    const tgtSpan = horizontal ? tgtArea.height : tgtArea.width;
    tol = PERP_TOL / Math.max(1, Math.min(srcSpan, tgtSpan));
  }

  const perpMatch = Math.abs(s.start - t.start) <= tol && Math.abs(s.end - t.end) <= tol;
  if (perpMatch) {
    const fromFirstSide = direction === "right" || direction === "down";
    return { axis: horizontal ? "vertical" : "horizontal", place: fromFirstSide ? "before" : "after" };
  }
  const srcCentre = (s.start + s.end) / 2;
  const tgtCentre = (t.start + t.end) / 2;
  return { axis: horizontal ? "horizontal" : "vertical", place: srcCentre < tgtCentre ? "before" : "after" };
}

// Whether `frame`'s centre lies in the middle of `tile`: within its middle
// fifth on both axes (`edge` of the span in from each side). A window that
// arrives there says nothing about which side of the tile it wants, so the
// caller should split the tile as it would for a new window (along its longer
// side), rather than read a side out of a few pixels' offset (PR-35(b)).
// Narrower than a drag drop's centre zone on purpose: a half-width window
// that Mutter moves across monitors keeps its relative position, so its
// centre lands a quarter of the way in, and that is a side.
export function isCentredOn(frame: WorkAreaRect, tile: WorkAreaRect, edge = 0.4): boolean {
  if (tile.width <= 0 || tile.height <= 0) return false;
  const dx = (frame.x + frame.width / 2 - tile.x) / tile.width;
  const dy = (frame.y + frame.height / 2 - tile.y) / tile.height;
  return dx >= edge && dx <= 1 - edge && dy >= edge && dy <= 1 - edge;
}

// How far, in pixels, a tile's edge may be from its monitor's and still
// count as on it, and a monitor from the source's side and still be beyond it.
const EDGE_TOL = 4;

// The nearest of `candidates` that a tile shares a border with in
// `direction`, or null. The tile must sit on its monitor's edge in
// `direction`, and the candidate lie beyond that edge, overlapping the tile
// across it: an interior tile (the top-left of a 2x2 grid) cannot escape to
// a side monitor by moving up, as they share no border.
export function emptyMonitorInDirection(
  srcArea: WorkAreaRect,
  srcTile: WorkAreaRect,
  direction: Direction,
  candidates: Array<{ monitorIndex: number; area: WorkAreaRect }>,
): number | null {
  const flush = ((): boolean => {
    switch (direction) {
      case "right": return Math.abs((srcTile.x + srcTile.width) - (srcArea.x + srcArea.width)) <= EDGE_TOL;
      case "left":  return Math.abs(srcTile.x - srcArea.x) <= EDGE_TOL;
      case "down":  return Math.abs((srcTile.y + srcTile.height) - (srcArea.y + srcArea.height)) <= EDGE_TOL;
      case "up":    return Math.abs(srcTile.y - srcArea.y) <= EDGE_TOL;
    }
  })();
  if (!flush) return null;

  let best: { monitorIndex: number; dist: number } | null = null;
  for (const { monitorIndex, area } of candidates) {
    let inDir = false;
    let perpOverlap = false;
    let dist = 0;
    switch (direction) {
      case "right":
        inDir = area.x + EDGE_TOL >= srcArea.x + srcArea.width;
        perpOverlap = srcTile.y < area.y + area.height && srcTile.y + srcTile.height > area.y;
        dist = area.x - (srcArea.x + srcArea.width);
        break;
      case "left":
        inDir = area.x + area.width <= srcArea.x + EDGE_TOL;
        perpOverlap = srcTile.y < area.y + area.height && srcTile.y + srcTile.height > area.y;
        dist = srcArea.x - (area.x + area.width);
        break;
      case "down":
        inDir = area.y + EDGE_TOL >= srcArea.y + srcArea.height;
        perpOverlap = srcTile.x < area.x + area.width && srcTile.x + srcTile.width > area.x;
        dist = area.y - (srcArea.y + srcArea.height);
        break;
      case "up":
        inDir = area.y + area.height <= srcArea.y + EDGE_TOL;
        perpOverlap = srcTile.x < area.x + area.width && srcTile.x + srcTile.width > area.x;
        dist = srcArea.y - (area.y + area.height);
        break;
    }
    if (!inDir || !perpOverlap) continue;
    if (best === null || dist < best.dist) best = { monitorIndex, dist };
  }
  return best ? best.monitorIndex : null;
}

// Which side of `tile` the rect `frame` sits on, as a split to insert with.
// Offsets are normalized by the tile's own extent so the comparison is about
// which edge the window is nearer, not which axis happens to be longer in
// pixels: a third of the way off-centre in a narrow tile beats the same
// pixel offset in a wide one.
export function sideOfTile(frame: WorkAreaRect, tile: WorkAreaRect): Insertion {
  const dx = (frame.x + frame.width / 2) - (tile.x + tile.width / 2);
  const dy = (frame.y + frame.height / 2) - (tile.y + tile.height / 2);
  const nx = tile.width > 0 ? dx / tile.width : 0;
  const ny = tile.height > 0 ? dy / tile.height : 0;

  if (Math.abs(nx) >= Math.abs(ny)) {
    return { axis: "vertical", place: nx < 0 ? "before" : "after" };
  }
  return { axis: "horizontal", place: ny < 0 ? "before" : "after" };
}
