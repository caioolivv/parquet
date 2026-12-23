// SPDX-License-Identifier: GPL-3.0-or-later

// Assertions shared by the scenarios. They compare Mutter's state (where each
// window actually is) with the layout model's (where it should be).

import assert from "node:assert/strict";

import type { Snapshot, SnapshotNode, SnapshotTile } from "../../src/model/DebugSnapshot.js";
import type { Rect, WindowState } from "./session.js";

export function rect(r: Rect): string {
  return `${r.width}x${r.height}+${r.x}+${r.y}`;
}

// The size spawn-windows.js opens its windows at.
export const NATURAL = { width: 640, height: 400 };

// Where a window of this size goes when it is floated.
export const centered = (size: { width: number; height: number }, area: Rect): Rect => ({
  x: area.x + Math.trunc((area.width - size.width) / 2),
  y: area.y + Math.trunc((area.height - size.height) / 2),
  width: size.width,
  height: size.height,
});

// A slow client's variant takes the path it names only if no commit wait ran out.
export function assertCommittedInTime(log: string[]): void {
  assert.deepEqual(
    log.filter((l) => /commit timeout for /.test(l)),
    [],
    "commit in time",
  );
}

export function tileFor(snap: Snapshot, id: number): SnapshotTile | undefined {
  return snap.tiles.find((t) => t.id === id);
}

// Every tiled window's frame is its tile, to the pixel. Windows whose tile is
// excluded (kept maximized, dragged) and windows with no tile are skipped.
export function assertFramesMatchTiles(snap: Snapshot, windows: WindowState[]): void {
  const wrong: string[] = [];
  for (const t of snap.tiles) {
    if (t.excluded || t.workspace !== snap.activeWorkspace) continue;
    const w = windows.find((x) => x.id === t.id);
    if (!w) continue;
    if (rect(w.frame) !== rect(t)) wrong.push(`${t.title}: frame ${rect(w.frame)}, tile ${rect(t)}`);
  }
  assert.deepEqual(wrong, [], "windows away from their tiles");
}

// The tree's shape with titles shortened by `name`, e.g. "V(w1, H(w2, w3))".
// Ratios are shown when not 0.5, to three decimals.
export function shapeOf(node: SnapshotNode | null, name = (t: string): string => t): string {
  if (node === null) return "null";
  // A stack: its windows in order, the one shown starred.
  if ("leaf" in node) {
    if (!node.stack) return name(node.title);
    return `S(${node.stack.map((w) => (w.id === node.id ? "*" : "") + name(w.title)).join(", ")})`;
  }
  const axis = node.split === "vertical" ? "V" : "H";
  const ratio = Math.abs(node.ratio - 0.5) < 1e-9 ? "" : `@${node.ratio.toFixed(3)}`;
  return `${axis}${ratio}(${shapeOf(node.first, name)}, ${shapeOf(node.second, name)})`;
}

// "test-window r1 w2 min700" -> "w2", for compact shapes.
export const short = (title: string): string => /\bw\d+\b/.exec(title)?.[0] ?? title;

// Leaves per window across every tree: each managed window must own one.
export function leafCounts(snap: Snapshot): Map<number, number> {
  const out = new Map<number, number>();
  const visit = (n: SnapshotNode | null): void => {
    if (n === null) return;
    if ("leaf" in n) {
      // Every window of a stack, the one shown among them.
      for (const id of n.stack ? n.stack.map((w) => w.id) : [n.id]) out.set(id, (out.get(id) ?? 0) + 1);
    } else {
      visit(n.first);
      visit(n.second);
    }
  };
  for (const t of snap.trees) visit(t.tree);
  return out;
}

// The windows hidden in stacks across every tree: every member but the
// one each stack shows.
export function stackHidden(snap: Snapshot): Set<number> {
  const out = new Set<number>();
  const visit = (n: SnapshotNode | null): void => {
    if (n === null) return;
    if ("leaf" in n) {
      for (const w of n.stack ?? []) if (w.id !== n.id) out.add(w.id);
    } else {
      visit(n.first);
      visit(n.second);
    }
  };
  for (const t of snap.trees) visit(t.tree);
  return out;
}

export function treeOn(snap: Snapshot, monitor: number): SnapshotNode | null {
  return snap.trees.find((t) => t.workspace === snap.activeWorkspace && t.monitor === monitor)?.tree ?? null;
}

// Overlap area of two rects, 0 when they do not intersect.
export function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export function assertNoOverlap(windows: WindowState[]): void {
  const pairs: string[] = [];
  for (let i = 0; i < windows.length; i++) {
    for (let j = i + 1; j < windows.length; j++) {
      const a = windows[i],
        b = windows[j];
      if (a.minimized || b.minimized || a.workspace !== b.workspace) continue;
      if (overlap(a.frame, b.frame) > 0) {
        pairs.push(`${a.title} ${rect(a.frame)} overlaps ${b.title} ${rect(b.frame)}`);
      }
    }
  }
  assert.deepEqual(pairs, [], "overlapping windows");
}
