// SPDX-License-Identifier: GPL-3.0-or-later

// Parsing `test-session.sh trace` output: one line per window layer whose
// drawing changed in a painted frame, e.g.
//   12.3ms #45@0:23 w123: "title" drawn 976x1061+950+28 op=255 scale=1.000,1.000 at 948x1032+964+40 frame 948x1032+964+40 target 948x1032+964+40
//   12.3ms #45 c123: "title" drawn 948x1032+8+40 op=255 frame 948x1032+964+40 target 948x1032+964+40
//   12.3ms #46 c123: gone
//   12.3ms #45 s123: "title" drawn 1920x1048+0+32 op=255 frame 948x1032+964+40
// `w<id>` is the window's actor, `c<id>` the WindowTransition snapshot clone
// standing in for it (named after the window, so it can be told apart from
// another window's), `s<id>` the shell's own size-change snapshot (its
// un-maximize stretch, windowManager.js `_prepareAnimationInfo`; a "pending"
// line, before the shell shows it, is not a drawn line). `drawn` is the
// layer's transformed extents (where it is on screen; an actor's include its
// shadow margins, a clone's do not), and an actor's `at` is where its frame
// is drawn within them, which is what a clone's `drawn` is too;
// `frame` is Mutter's frame rect, where the window is; `target` its tile in
// the layout model, where it was last asked to go (Mutter's frame follows a
// resize only once the client commits it). `target` is absent for a window
// the layout does not place, and on builds without the debug snapshot.
// `p0` is the drag's drop preview. `#45@0:23` is the stage's 45th paint, of
// monitor 0, that monitor's 23rd; with several monitors a layer's lines are
// per monitor. Traces from before PR-66 have just `#45`.

import type { Rect } from "./session.js";

export type Layer = "actor" | "clone" | "shell" | "preview";

const LAYERS: Record<string, Layer> = { w: "actor", c: "clone", s: "shell", p: "preview" };

export type TraceEntry = {
  ms: string;
  paint: number;
  // The monitor whose view painted, and its own paint count. Absent in traces
  // from before they were recorded.
  monitor?: number;
  monitorPaint?: number;
  layer: Layer;
  id: number;
  title: string;
  drawn: Rect;
  opacity: number;
  // Actors only; absent in traces from before it was recorded.
  at?: Rect;
  frame: Rect;
  target?: Rect;
};

const RE =
  /^([\d.]+)ms #(\d+)(?:@(-?\d+):(\d+))? ([wcsp])(\d+): (".*") drawn (\d+)x(\d+)\+(-?\d+)\+(-?\d+) op=(\d+) .*frame (\d+)x(\d+)\+(-?\d+)\+(-?\d+)(?: target (\d+)x(\d+)\+(-?\d+)\+(-?\d+))?$/;
const AT = / at (\d+)x(\d+)\+(-?\d+)\+(-?\d+) /;
const GONE = /^([\d.]+)ms #(\d+)(?:@-?\d+:\d+)? ([wcsp])(\d+): gone$/;

type Gone = { ms: string; paint: number; layer: Layer; id: number; gone: true };

function parseLine(l: string): TraceEntry | Gone | null {
  const g = GONE.exec(l);
  if (g) {
    return { ms: g[1], paint: Number(g[2]), layer: LAYERS[g[3]], id: Number(g[4]), gone: true };
  }
  const m = RE.exec(l);
  if (!m) return null;
  const n = (i: number): number => Number(m[i]);
  const a = AT.exec(l);
  return {
    ms: m[1], paint: n(2), layer: LAYERS[m[5]], id: n(6),
    ...(m[3] ? { monitor: n(3), monitorPaint: n(4) } : {}),
    title: JSON.parse(m[7]) as string,
    drawn: { width: n(8), height: n(9), x: n(10), y: n(11) },
    opacity: n(12),
    frame: { width: n(13), height: n(14), x: n(15), y: n(16) },
    ...(a ? { at: { width: Number(a[1]), height: Number(a[2]), x: Number(a[3]), y: Number(a[4]) } } : {}),
    ...(m[17] ? { target: { width: n(17), height: n(18), x: n(19), y: n(20) } } : {}),
  };
}

// Every drawn line, actors and clones alike, the shell's too (`layer` tells
// them apart).
export function parseTrace(lines: string[]): TraceEntry[] {
  return lines.flatMap((l) => {
    const e = parseLine(l);
    return e && !("gone" in e) ? [e] : [];
  });
}

const centre = (r: Rect): [number, number] => [r.x + r.width / 2, r.y + r.height / 2];
const dist = (a: [number, number], b: [number, number]): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Paints where a window was drawn *further* from where it is going than on
// its previous paint: its target tile when the trace has one, else Mutter's
// frame. An ease only ever closes that distance, so an increase is a jump the
// wrong way: an animation restarted from a stale position (PR-48), say.
//
// What counts as "where the window is drawn" is its visible layer: the actor
// when it is visible, otherwise the snapshot clone standing in for it (a
// WindowTransition hides the actor until the client commits, and the clone is
// then all there is to see). Both are visible during a crossfade, when the
// actor, coming in, is the one followed. An actor is placed by where its
// frame is drawn (`at`), so that handing over between the two layers does not
// read as a move by the width of a scaled shadow. Measured centre to centre,
// against the target at the later paint; `tol` px allows rounding.
//
// One kind of move away is not a jump: an ease carrying on as it was. The
// layout model changes when the key is pressed and the relayout runs on an
// idle after it, so a paint can fall in between, with the target already new
// and the window still easing toward the old one. A step in the same
// direction as the previous one and no longer (an ease-out only slows down)
// is that. A restart from a stale position is many times longer.
export function movesAwayFromTarget(lines: string[], tol = 4): string[] {
  const actors = new Map<number, TraceEntry>();
  const clones = new Map<number, TraceEntry>();
  const targets = new Map<number, Rect>();
  const shown = new Map<number, { pos: [number, number]; layer: TraceEntry["layer"] }>();
  const steps = new Map<number, [number, number]>();
  const out: string[] = [];

  const visible = (id: number): TraceEntry | undefined => {
    const a = actors.get(id);
    if (a && a.opacity > 0) return a;
    const c = clones.get(id);
    return c && c.opacity > 0 ? c : undefined;
  };

  // Lines come in paint order; a paint's lines are applied together, then
  // every window they touched is judged once.
  const parsed = lines.map(parseLine).filter((e): e is TraceEntry | Gone => e !== null);
  for (let i = 0; i < parsed.length;) {
    const paint = parsed[i].paint;
    const touched = new Set<number>();
    for (; i < parsed.length && parsed[i].paint === paint; i++) {
      const e = parsed[i];
      // The shell's own stretch is judged elsewhere: what is followed here is
      // where our layout and transitions put the window.
      if (e.layer === "shell" || e.layer === "preview") continue;
      const map = e.layer === "actor" ? actors : clones;
      touched.add(e.id);
      if ("gone" in e) {
        map.delete(e.id);
        continue;
      }
      map.set(e.id, e);
      // Both layers' lines carry the window's frame and target, read at the
      // same paint.
      targets.set(e.id, e.target ?? e.frame);
    }
    for (const id of touched) {
      const now = visible(id);
      if (!now) {
        shown.delete(id);
        steps.delete(id);
        continue;
      }
      const pos = centre(now.at ?? now.drawn);
      const last = shown.get(id);
      if (last) {
        const was = last.pos;
        const target = centre(targets.get(id) ?? now.frame);
        const before = dist(was, target);
        const after = dist(pos, target);
        const step: [number, number] = [pos[0] - was[0], pos[1] - was[1]];
        const prev = steps.get(id);
        const carriesOn = prev !== undefined &&
          step[0] * prev[0] + step[1] * prev[1] > 0 &&
          Math.hypot(...step) <= Math.hypot(...prev) + tol;
        if (after > before + tol && !carriesOn) {
          const via = last.layer === now.layer ? now.layer : `${last.layer} -> ${now.layer}`;
          out.push(`${now.ms}ms #${paint} ${now.title} (${via}): ${before.toFixed(0)} -> ${after.toFixed(0)}px from its target`);
        }
        if (step[0] !== 0 || step[1] !== 0) steps.set(id, step);
      }
      shown.set(id, { pos, layer: now.layer });
    }
  }
  return out;
}

type Span = { x: [number, number]; y: [number, number] };

// Each window's span: from the least to the greatest x and y of every frame
// and target it had in the trace.
function spans(entries: TraceEntry[]): Map<number, Span> {
  const span = new Map<number, Span>();
  for (const e of entries) {
    const s = span.get(e.id) ?? { x: [Infinity, -Infinity], y: [Infinity, -Infinity] };
    for (const r of [e.frame, e.target ?? e.frame]) {
      s.x = [Math.min(s.x[0], r.x), Math.max(s.x[1], r.x)];
      s.y = [Math.min(s.y[0], r.y), Math.max(s.y[1], r.y)];
    }
    span.set(e.id, s);
  }
  return span;
}

// Paints where a window was drawn outside the span between where it was and
// where it is going (PR-79): left of every frame and target it had in the
// trace, or right of them, and likewise above and below. An ease stays between
// its ends. A cascade started before Mutter moved the frame is added to the
// old position instead, and draws the window a whole tile past its target for
// the wait; it is in the very first line of the trace, so "further from the
// target than the paint before" (movesAwayFromTarget) cannot see it. Layers
// follow the same rule as there: the actor's frame is `at`, a clone's its
// `drawn` rect. `tol` px allows rounding.
export function drawnOffItsWay(lines: string[], tol = 4): string[] {
  const entries = parseTrace(lines).filter((e) => e.layer === "actor" || e.layer === "clone");
  const span = spans(entries);
  const out: string[] = [];
  for (const e of entries) {
    if (e.opacity === 0) continue;
    const s = span.get(e.id)!;
    const r = e.layer === "actor" ? e.at ?? e.drawn : e.drawn;
    if (r.x < s.x[0] - tol || r.x > s.x[1] + tol || r.y < s.y[0] - tol || r.y > s.y[1] + tol) {
      out.push(`${e.ms}ms #${e.paint} ${e.title} (${e.layer}) drawn at ${r.x},${r.y}, outside ${s.x.join("..")} x ${s.y.join("..")}`);
    }
  }
  return out;
}

// Paints where a window leapt across more than `share` of the way between its
// tiles in one go (PR-79): a move that did not animate, the window jumping
// from one tile to the other. The first step of the 150ms ease-out-expo the
// neighbours of a new window move on (PR-80) is already over half of the way
// at 60Hz, and about two thirds when the first paint comes late, so only a
// step of most of the way counts. The
// span is the window's, as in drawnOffItsWay.
export function leaps(lines: string[], share = 0.8): string[] {
  const entries = parseTrace(lines).filter((e) => e.layer === "actor" || e.layer === "clone");
  const span = spans(entries);
  const last = new Map<number, Rect>();
  const out: string[] = [];
  for (const e of entries) {
    if (e.opacity === 0) continue;
    const r = e.layer === "actor" ? e.at ?? e.drawn : e.drawn;
    const was = last.get(e.id);
    last.set(e.id, r);
    if (!was) continue;
    const s = span.get(e.id)!;
    const w = s.x[1] - s.x[0];
    const h = s.y[1] - s.y[0];
    if ((w > 0 && Math.abs(r.x - was.x) > share * w) || (h > 0 && Math.abs(r.y - was.y) > share * h)) {
      out.push(`${e.ms}ms #${e.paint} ${e.title} (${e.layer}) leapt ${was.x},${was.y} -> ${r.x},${r.y} in one paint`);
    }
  }
  return out;
}
