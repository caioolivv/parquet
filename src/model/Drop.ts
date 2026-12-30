// SPDX-License-Identifier: GPL-3.0-or-later

import { applyGaps } from "./Gaps.js";
import { splitRect } from "./Rect.js";
import type { MetaWindow, SplitAxis, WindowFrame, WorkAreaRect } from "./types.js";

type Rect = WorkAreaRect;
const DROP_ZONE_EDGE_FRACTION = 0.25;

type Zone = "center" | "left" | "right" | "top" | "bottom";

export type DropResolution =
  | { kind: "none" }
  // Alt held over a tiled window: it floats where it is.
  | { kind: "float" }
  // Onto a monitor that shows no tiles: with tiling off the window stays where
  // it is, in focus mode it joins the strip.
  | { kind: "release"; targetMon: number }
  | { kind: "snap-back"; previewRect: Rect }
  | { kind: "empty-monitor"; targetMon: number; previewRect: Rect }
  | { kind: "swap"; targetMon: number; target: MetaWindow; previewRect: Rect }
  // Ctrl held over a tile's center: the window joins its stack.
  | { kind: "stack"; targetMon: number; target: MetaWindow; previewRect: Rect }
  | {
      kind: "split-insert";
      targetMon: number;
      target: MetaWindow;
      axis: SplitAxis;
      place: "before" | "after";
      previewRect: Rect;
    };

// The zone of a tile the pointer is over: its center, or the edge it is
// nearest. Each edge takes a quarter of the tile's width or height.
function zoneFor(hit: WindowFrame, px: number, py: number): Zone {
  const f = DROP_ZONE_EDGE_FRACTION;
  const dx = (px - hit.x) / hit.width;
  const dy = (py - hit.y) / hit.height;

  if (dx >= f && dx <= 1 - f && dy >= f && dy <= 1 - f) {
    return "center";
  }
  const dists = [
    { z: "left" as Zone, d: dx },
    { z: "right" as Zone, d: 1 - dx },
    { z: "top" as Zone, d: dy },
    { z: "bottom" as Zone, d: 1 - dy },
  ];
  dists.sort((a, b) => a.d - b.d);
  return dists[0].z;
}

// Edge zone: split-insert. Derive preview from the un-gapped tile rect so
// the split math matches the BSP tree, then apply gaps to the halves so the
// overlay reflects the final post-relayout positions (not the gapped hit rect
// divided by 2, which would be too small).
function splitInsertAt(
  hit: WindowFrame,
  zone: Exclude<Zone, "center">,
  rawFrames: WindowFrame[],
  workArea: WorkAreaRect,
  gapInner: number,
  gapOuter: number,
  targetMon: number,
): DropResolution {
  let axis: SplitAxis;
  let place: "before" | "after";
  const splitAxis: SplitAxis = zone === "left" || zone === "right" ? "vertical" : "horizontal";
  const rawHit = rawFrames.find((f) => f.window === hit.window) ?? hit;
  const [rawFirst, rawSecond] = splitRect(rawHit, splitAxis, 0.5);
  const [gappedFirst] = applyGaps([{ window: hit.window, ...rawFirst }], workArea, gapInner, gapOuter);
  const [gappedSecond] = applyGaps([{ window: hit.window, ...rawSecond }], workArea, gapInner, gapOuter);
  let previewRect: Rect;
  switch (zone) {
    case "left":
      axis = "vertical";
      place = "before";
      previewRect = {
        x: gappedFirst.x,
        y: gappedFirst.y,
        width: gappedFirst.width,
        height: gappedFirst.height,
      };
      break;
    case "right":
      axis = "vertical";
      place = "after";
      previewRect = {
        x: gappedSecond.x,
        y: gappedSecond.y,
        width: gappedSecond.width,
        height: gappedSecond.height,
      };
      break;
    case "top":
      axis = "horizontal";
      place = "before";
      previewRect = {
        x: gappedFirst.x,
        y: gappedFirst.y,
        width: gappedFirst.width,
        height: gappedFirst.height,
      };
      break;
    case "bottom":
    default:
      axis = "horizontal";
      place = "after";
      previewRect = {
        x: gappedSecond.x,
        y: gappedSecond.y,
        width: gappedSecond.width,
        height: gappedSecond.height,
      };
      break;
  }

  return {
    kind: "split-insert",
    targetMon,
    target: hit.window,
    axis,
    place,
    previewRect,
  };
}

// All tiled drags use the same zones, including a whole stack. Ctrl selects
// stacking only at the center; the edges always insert beside the tile.
export function dropOnTile(
  hit: WindowFrame,
  px: number,
  py: number,
  stacking: boolean,
  rawFrames: WindowFrame[],
  workArea: WorkAreaRect,
  gapInner: number,
  gapOuter: number,
  targetMon: number,
): DropResolution {
  const zone = zoneFor(hit, px, py);
  if (zone !== "center") return splitInsertAt(hit, zone, rawFrames, workArea, gapInner, gapOuter, targetMon);
  const previewRect: Rect = { x: hit.x, y: hit.y, width: hit.width, height: hit.height };
  return { kind: stacking ? "stack" : "swap", targetMon, target: hit.window, previewRect };
}
