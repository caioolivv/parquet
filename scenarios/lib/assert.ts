// SPDX-License-Identifier: GPL-3.0-or-later

// Assertions shared by the scenarios. They compare Mutter's state (where each
// window actually is) with the layout model's (where it should be).

import assert from "node:assert/strict";

import type { Snapshot, SnapshotNode, SnapshotTile } from "../../src/DebugSnapshot.js";
import type { Rect, WindowState } from "./session.js";

export function rect(r: Rect): string {
  return `${r.width}x${r.height}+${r.x}+${r.y}`;
}

// Equal within `tol` pixels on every edge. LayoutApplier treats a frame
// within 1px of its target as placed (PR-20, against a whole-grid pulse), so
// a 1px nudge from Mutter itself is left alone by design. PR-62 tracks
// removing that; the callers become strict when it lands.
export function nearlySame(a: Rect, b: Rect, tol = 1): boolean {
  return (
    Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol && Math.abs(a.height - b.height) <= tol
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
  if ("leaf" in node) return name(node.title);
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
    if ("leaf" in n) out.set(n.id, (out.get(n.id) ?? 0) + 1);
    else {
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
      const a = windows[i], b = windows[j];
      if (a.minimized || b.minimized || a.workspace !== b.workspace) continue;
      if (overlap(a.frame, b.frame) > 0) {
        pairs.push(`${a.title} ${rect(a.frame)} overlaps ${b.title} ${rect(b.frame)}`);
      }
    }
  }
  assert.deepEqual(pairs, [], "overlapping windows");
}
