import type { Direction } from "./LayoutTree.js";
import type { SplitAxis, WindowFrame } from "./types.js";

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

// Chooses how to split the target's tile when the moved window is inserted
// next to it. If source and target cover the same extent across the move
// (within PERP_TOL), the split is perpendicular to the move, with the moved
// window on the side it came from. Otherwise (the target is taller, or
// offset), the split runs along the move and the moved window takes the half
// nearer its own centre.
export function chooseInsertion(
  direction: Direction,
  src: WindowFrame,
  tgt: WindowFrame,
): Insertion {
  const horizontal = direction === "left" || direction === "right";

  const s = perpExtent(src, horizontal);
  const t = perpExtent(tgt, horizontal);

  const perpMatch = Math.abs(s.start - t.start) <= PERP_TOL && Math.abs(s.end - t.end) <= PERP_TOL;
  if (perpMatch) {
    const fromFirstSide = direction === "right" || direction === "down";
    return { axis: horizontal ? "vertical" : "horizontal", place: fromFirstSide ? "before" : "after" };
  }
  const srcCentre = (s.start + s.end) / 2;
  const tgtCentre = (t.start + t.end) / 2;
  return { axis: horizontal ? "horizontal" : "vertical", place: srcCentre < tgtCentre ? "before" : "after" };
}
