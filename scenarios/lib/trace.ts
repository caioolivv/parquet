// SPDX-License-Identifier: GPL-3.0-or-later

// Parsing `test-session.sh trace` output: one line per window layer whose
// drawing changed in a painted frame, `#45@0:23` being the stage's 45th paint,
// monitor 0's 23rd. The layer is `w<id>` (actor), `c<id>` (WindowTransition
// snapshot clone), `s<id>` (the shell's own size-change snapshot) or `p0` (drop
// preview). `drawn` is the layer's extents on screen (an actor's include its
// shadow), `at` where an actor's frame is drawn within them, `frame` Mutter's
// frame rect and `target` the layout model's tile (absent where it places
// none). A line with just `#45` parses too.

import assert from "node:assert/strict";

import type { Rect } from "./session.js";

export type Layer = "actor" | "clone" | "shell" | "preview";

const LAYERS: Record<string, Layer> = { w: "actor", c: "clone", s: "shell", p: "preview" };

export type TraceEntry = {
  ms: string;
  paint: number;
  // The monitor whose view painted, and its own paint count. Absent in lines
  // that do not carry them.
  monitor?: number;
  monitorPaint?: number;
  layer: Layer;
  id: number;
  title: string;
  drawn: Rect;
  opacity: number;
  // Actors only; absent in lines that do not carry it.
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
    ms: m[1],
    paint: n(2),
    layer: LAYERS[m[5]],
    id: n(6),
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

const center = (r: Rect): [number, number] => [r.x + r.width / 2, r.y + r.height / 2];
const dist = (a: [number, number], b: [number, number]): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Whether a step that ended at `pos` left `goal` behind.
function passes(pos: [number, number], step: [number, number], goal: [number, number], tol: number): boolean {
  const beyond = (pos[0] - goal[0]) * step[0] + (pos[1] - goal[1]) * step[1];
  return beyond > tol * Math.hypot(...step);
}

// Whether `now` is a first step of an ease from `was` to `to`: every side the
// same share of its way there, and no more than half.
function startsToward(now: Rect, was: Rect, to: Rect, tol: number): boolean {
  const sides = ["x", "y", "width", "height"] as const;
  const way = (side: (typeof sides)[number]): number => to[side] - was[side];
  const longest = sides.reduce((a, b) => (Math.abs(way(b)) > Math.abs(way(a)) ? b : a));
  if (way(longest) === 0) return false;
  const share = (now[longest] - was[longest]) / way(longest);
  return (
    share > 0 &&
    share <= 0.5 &&
    sides.every((side) => Math.abs(was[side] + way(side) * share - now[side]) <= tol)
  );
}

// Paints where a window was drawn further from where it is going than on its
// previous paint: its target tile, else Mutter's frame. An ease only closes
// that distance, so an increase is a jump the wrong way.
//
// "Where it is drawn" is the visible layer: the actor, else the snapshot clone
// standing in for it; during a crossfade, the actor. An actor is placed by
// its `at` rect so a handover between layers does not read as a shadow-wide
// move. Measured center to center; `tol` px allows rounding.
//
// An ease carrying on is not a jump: the model changes when the key is
// pressed and the relayout runs on an idle after, so a paint can fall between
// with the window still easing toward the old target. A step in the previous
// step's direction, no faster and not past the target as it was is that: a late
// paint makes it longer, a wait between two paints that moved nothing does not.
// A restart from a stale position is many times longer. An ease can also have
// its first step in that paint, with none before to go by: it must start toward
// the target as it was.
export function movesAwayFromTarget(lines: string[], tol = 4): string[] {
  const actors = new Map<number, TraceEntry>();
  const clones = new Map<number, TraceEntry>();
  const targets = new Map<number, Rect>();
  const shown = new Map<number, { at: Rect; target: Rect; layer: Layer; ms: number; paint: number }>();
  // How far each window last moved, and the time that took.
  const steps = new Map<number, { by: [number, number]; ms: number }>();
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
  for (let i = 0; i < parsed.length; ) {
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
      const at = now.at ?? now.drawn;
      const pos = center(at);
      const goal = targets.get(id) ?? now.frame;
      const count = now.monitorPaint ?? paint;
      const last = shown.get(id);
      if (last) {
        const was = center(last.at);
        const target = center(goal);
        const before = dist(was, target);
        const after = dist(pos, target);
        const step: [number, number] = [pos[0] - was[0], pos[1] - was[1]];
        const prev = steps.get(id);
        const ms = Number(now.ms) - last.ms;
        const late = prev && prev.ms > 0 && count === last.paint + 1 ? Math.max(1, ms / prev.ms) : 1;
        const carriesOn =
          prev !== undefined &&
          step[0] * prev.by[0] + step[1] * prev.by[1] > 0 &&
          !passes(pos, step, center(last.target), tol) &&
          Math.hypot(...step) <= Math.hypot(...prev.by) * late + tol;
        const retargeted = dist(center(last.target), target) > tol;
        const starts = prev === undefined && retargeted && startsToward(at, last.at, last.target, tol);
        if (after > before + tol && !carriesOn && !starts) {
          const via = last.layer === now.layer ? now.layer : `${last.layer} -> ${now.layer}`;
          out.push(
            `${now.ms}ms #${paint} ${now.title} (${via}): ${before.toFixed(0)} -> ${after.toFixed(0)}px from its target`,
          );
        }
        if (step[0] !== 0 || step[1] !== 0) steps.set(id, { by: step, ms });
      }
      shown.set(id, { at, target: goal, layer: now.layer, ms: Number(now.ms), paint: count });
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

// Paints where a window was drawn outside the span of every frame and target
// it had in the trace: an ease stays between its ends. A cascade started before
// Mutter moved the frame is added to the old position and draws the window a
// tile past its target, in the first line of the trace, where
// movesAwayFromTarget cannot see it. `tol` px allows rounding.
export function drawnOffItsWay(lines: string[], tol = 4): string[] {
  const entries = parseTrace(lines).filter((e) => e.layer === "actor" || e.layer === "clone");
  const span = spans(entries);
  const out: string[] = [];
  for (const e of entries) {
    if (e.opacity === 0) continue;
    const s = span.get(e.id)!;
    const r = e.layer === "actor" ? (e.at ?? e.drawn) : e.drawn;
    if (r.x < s.x[0] - tol || r.x > s.x[1] + tol || r.y < s.y[0] - tol || r.y > s.y[1] + tol) {
      out.push(
        `${e.ms}ms #${e.paint} ${e.title} (${e.layer}) drawn at ${r.x},${r.y}, outside ${s.x.join("..")} x ${s.y.join("..")}`,
      );
    }
  }
  return out;
}

// Paints where a window leapt across more than `share` of the way between its
// tiles in one go: a move that did not animate. The first step of an
// ease-out-cubic move is about a fifth of the way at 60Hz. The span is the
// window's, as in drawnOffItsWay.
export function leaps(lines: string[], share = 0.5): string[] {
  const entries = parseTrace(lines).filter((e) => e.layer === "actor" || e.layer === "clone");
  const span = spans(entries);
  const last = new Map<number, Rect>();
  const out: string[] = [];
  for (const e of entries) {
    if (e.opacity === 0) continue;
    const r = e.layer === "actor" ? (e.at ?? e.drawn) : e.drawn;
    const was = last.get(e.id);
    last.set(e.id, r);
    if (!was) continue;
    const s = span.get(e.id)!;
    const w = s.x[1] - s.x[0];
    const h = s.y[1] - s.y[0];
    if ((w > 0 && Math.abs(r.x - was.x) > share * w) || (h > 0 && Math.abs(r.y - was.y) > share * h)) {
      out.push(
        `${e.ms}ms #${e.paint} ${e.title} (${e.layer}) leapt ${was.x},${was.y} -> ${r.x},${r.y} in one paint`,
      );
    }
  }
  return out;
}

// How wide `id` was drawn at each paint, as itself or as its snapshot.
export function widthsDrawn(lines: string[], id: number): number[] {
  return parseTrace(lines)
    .filter((e) => e.id === id && e.opacity > 0 && (e.layer === "actor" || e.layer === "clone"))
    .map((e) => (e.layer === "actor" ? (e.at ?? e.drawn) : e.drawn).width);
}

// The widths go from `from` to `to`, drawn in between on the way.
export function assertAnimated(widths: number[], from: Rect, to: Rect): void {
  const drawn = widths.join(" ");
  const [low, high] = [from.width, to.width].sort((a, b) => a - b);
  const between = new Set(widths.filter((w) => w > low + 4 && w < high - 4));
  assert.ok(Math.abs(widths[0] - from.width) <= 60, `starts where it was (${from.width}): ${drawn}`);
  assert.ok(between.size >= 3, `drawn on its way from ${from.width} to ${to.width}: ${drawn}`);
  assert.ok(Math.abs(widths.at(-1)! - to.width) <= 2, `ends at its own size: ${drawn}`);
}
