// SPDX-License-Identifier: GPL-3.0-or-later

// What must hold after any sequence of actions, once the session is at rest.

import type { Snapshot } from "../../src/model/DebugSnapshot.js";
import { leafCounts, overlap, rect, stackHidden } from "./assert.js";
import type { Rect, Session, WindowState } from "./session.js";

const inside = (a: Rect, b: Rect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

// Violations, as readable lines; empty when everything holds: tiled windows
// are on their tiles to the pixel, do not overlap and lie within their
// monitor; each window has exactly one leaf. Floating and kept-maximized
// windows are exempt. Focus mode's thumbnail windows keep their own frames:
// they must be hidden and mostly on their monitor.
export function violations(
  snap: Snapshot,
  windows: WindowState[],
  monitors: Array<{ geometry: Rect }>,
): string[] {
  const out: string[] = [];
  const floating = new Set(snap.floating.map((f) => f.id));
  const thumbnails = new Set((snap.focusMode ?? []).flatMap((m) => m.thumbnails.map((t) => t.id)));
  // A stack's hidden windows share its shown one's frame.
  const hiddenInStacks = stackHidden(snap);
  const active = windows.filter((w) => w.workspace === snap.activeWorkspace && !w.minimized);
  const tiled: WindowState[] = [];
  for (const t of snap.tiles) {
    if (t.workspace !== snap.activeWorkspace) continue;
    const w = active.find((x) => x.id === t.id);
    if (!w) {
      if (!windows.some((x) => x.id === t.id)) out.push(`leaf for a closed window: ${t.title} (${t.id})`);
      continue;
    }
    if (t.excluded) continue;
    if (thumbnails.has(w.id)) {
      if (w.actor?.visible) out.push(`thumbnail window ${w.title} (${w.id}) is visible`);
    } else if (hiddenInStacks.has(w.id)) {
      if (w.actor?.visible) out.push(`window ${w.title} (${w.id}) hidden in a stack is visible`);
    } else {
      tiled.push(w);
    }
    // A thumbnail window's "tile" in the snapshot is its own frame, so only
    // where it is can be checked: mostly on its monitor.
    const strip = thumbnails.has(w.id);
    if (!strip && rect(w.frame) !== rect(t))
      out.push(`${w.title} (${w.id}) at ${rect(w.frame)}, tile ${rect(t)}`);
    const mon = monitors[t.monitor]?.geometry;
    if (mon && !(strip ? overlap(w.frame, mon) * 2 >= w.frame.width * w.frame.height : inside(w.frame, mon)))
      out.push(`${w.title} (${w.id}) ${rect(w.frame)} outside monitor ${t.monitor}`);
  }
  for (let i = 0; i < tiled.length; i++) {
    for (let j = i + 1; j < tiled.length; j++) {
      if (overlap(tiled[i].frame, tiled[j].frame) > 0) {
        out.push(`${tiled[i].title} (${tiled[i].id}) overlaps ${tiled[j].title} (${tiled[j].id})`);
      }
    }
  }
  for (const [id, n] of leafCounts(snap)) if (n !== 1) out.push(`window ${id} has ${n} leaves`);
  // With tiling off a tree's windows have no tiles.
  const off = new Set((snap.noTiling ?? []).map((k) => `${k.workspace}:${k.monitor}`));
  const free = new Set(
    leafCounts({ ...snap, trees: snap.trees.filter((t) => off.has(`${t.workspace}:${t.monitor}`)) }).keys(),
  );
  for (const w of active) {
    const isChild = w.transientFor !== null;
    if (
      !isChild &&
      !floating.has(w.id) &&
      !free.has(w.id) &&
      !w.maximized &&
      !snap.tiles.some((t) => t.id === w.id)
    ) {
      out.push(`${w.title} (${w.id}) is neither tiled, floating nor maximized`);
    }
  }
  return out;
}

// Waits for rest, then checks every invariant.
export async function checkInvariants(s: Session): Promise<string[]> {
  const ws = await s.settled({ timeoutMs: 15000 });
  const [snap, mons] = await Promise.all([s.snapshot(), s.monitors()]);
  return violations(snap, ws, mons);
}
