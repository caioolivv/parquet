// Parsing `test-session.sh trace` output: one line per window whose drawing
// changed in a painted frame, e.g.
//   12.3ms #45 w123: "title" drawn 976x1061+950+28 op=255 scale=1.000,1.000 frame 948x1032+964+40
// `drawn` is the actor's transformed extents (where it is on screen, shadow
// margins included); `frame` is Mutter's frame rect, where the window is.

import type { Rect } from "./session.js";

export type TraceEntry = {
  ms: string;
  paint: number;
  id: number;
  title: string;
  drawn: Rect;
  opacity: number;
  frame: Rect;
};

const RE =
  /^([\d.]+)ms #(\d+) w(\d+): (".*") drawn (\d+)x(\d+)\+(-?\d+)\+(-?\d+) op=(\d+) .* frame (\d+)x(\d+)\+(-?\d+)\+(-?\d+)$/;

export function parseTrace(lines: string[]): TraceEntry[] {
  return lines.flatMap((l) => {
    const m = RE.exec(l);
    if (!m) return [];
    const n = (i: number): number => Number(m[i]);
    return [{
      ms: m[1], paint: n(2), id: n(3), title: JSON.parse(m[4]) as string,
      drawn: { width: n(5), height: n(6), x: n(7), y: n(8) },
      opacity: n(9),
      frame: { width: n(10), height: n(11), x: n(12), y: n(13) },
    }];
  });
}

const centre = (r: Rect): [number, number] => [r.x + r.width / 2, r.y + r.height / 2];
const dist = (a: [number, number], b: [number, number]): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Paints where a visible window was drawn *further* from where Mutter has it
// than on its previous paint. An ease only ever closes that distance, so an
// increase is a jump the wrong way: a transition restarted from a stale
// position (PR-48), say. Measured centre to centre, against the target at the
// later paint; `tol` px allows rounding.
export function movesAwayFromTarget(entries: TraceEntry[], tol = 4): string[] {
  const prev = new Map<number, TraceEntry>();
  const out: string[] = [];
  for (const e of entries) {
    const p = prev.get(e.id);
    if (p && p.opacity > 0 && e.opacity > 0) {
      const target = centre(e.frame);
      const before = dist(centre(p.drawn), target);
      const after = dist(centre(e.drawn), target);
      if (after > before + tol) {
        out.push(`${e.ms}ms #${e.paint} ${e.title}: ${before.toFixed(0)} -> ${after.toFixed(0)}px from its frame`);
      }
    }
    prev.set(e.id, e);
  }
  return out;
}
