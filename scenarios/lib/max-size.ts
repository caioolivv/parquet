// SPDX-License-Identifier: GPL-3.0-or-later

// Shared by the max-size scenarios: clients that cannot fill their tile, and
// the bar of a stack that shows one, sampled at every paint.

import assert from "node:assert/strict";

import { rect, short, tileFor } from "./assert.js";
import { type Rect, type Session, type WindowState } from "./session.js";
import { openInTurn } from "./steps.js";

export const LIMITED = ["--max-size", "500x400"];
export const SLOW = ["--slow-commit", "60"];
export const W2 = "test-window r1 w2 max500x400";
export const ROTATE = ["Super_L", "e"];

export const byName = (ws: WindowState[], name: string): WindowState => {
  const w = ws.find((x) => short(x.title) === name);
  assert.ok(w, `${name} is open`);
  return w;
};

export const middleOf = (tile: Rect, size: { width: number; height: number }): Rect => ({
  x: tile.x + Math.trunc((tile.width - size.width) / 2),
  y: tile.y + Math.trunc((tile.height - size.height) / 2),
  width: size.width,
  height: size.height,
});

// `w` is in the middle of the room the layout has for it, and smaller than it.
export async function assertCentered(s: Session, w: WindowState, what: string): Promise<Rect> {
  const tile = tileFor(await s.snapshot(), w.id);
  assert.ok(tile, `${what}: ${w.title} has a tile`);
  const room = { x: tile.x, y: tile.y, width: tile.width, height: tile.height };
  assert.ok(
    w.frame.width < room.width - 20 || w.frame.height < room.height - 20,
    `${what}: smaller than its room`,
  );
  assert.equal(rect(w.frame), rect(middleOf(room, w.frame)), `${what}: centered in ${rect(room)}`);
  return room;
}

// Asks for a relayout that changes nothing, and waits for it.
export async function relayoutInPlace(s: Session): Promise<void> {
  const mark = s.logMark();
  await s.setSetting("gap-inner", "i", 9);
  await s.waitForLog(/relayout: /, mark);
  await s.settled();
  await s.setSetting("gap-inner", "i", 8);
  await s.settled();
}

// Where the bar is and its tabs reach, and whether the stack's shown window,
// just above the bar in the stacking, is on its way.
export const SAMPLE = `() => {
  const group = global.window_group.get_children();
  const holder = group.find(c => c.name === "parquet-stack-strip");
  const bar = holder?.get_children().find(c => c.name === "parquet-stack-bar");
  if (!bar || !bar.is_mapped()) return null;
  const e = bar.get_transformed_extents();
  const tabs = holder.get_children().filter(c => c.name?.startsWith("parquet-stack:"))
    .map(c => c.get_transformed_extents());
  const actor = group.slice(group.indexOf(holder) + 1).find(c => c.meta_window);
  return {
    x: e.get_x(), y: e.get_y(), right: e.get_x() + e.get_width(),
    tabsLeft: Math.min(...tabs.map(t => t.get_x())),
    tabsRight: Math.max(...tabs.map(t => t.get_x() + t.get_width())),
    moving: !!actor && (actor.opacity === 0 || actor.translation_x !== 0 || actor.translation_y !== 0),
  };
}`;
// The same at every paint from here.
export const PROBE = `(() => {
  const sample = ${SAMPLE};
  globalThis.__parquetBar = [];
  globalThis.__parquetBarId = global.stage.connect("after-paint", () => {
    const now = sample();
    if (now) __parquetBar.push(now);
  });
  return 0;
})()`;
export const STOP = "global.stage.disconnect(__parquetBarId); __parquetBar";
export type BarPaint = {
  x: number;
  y: number;
  right: number;
  tabsLeft: number;
  tabsRight: number;
  moving: boolean;
};

export async function bar(s: Session): Promise<BarPaint> {
  const now = await s.eval<BarPaint | null>(`(${SAMPLE})()`);
  assert.ok(now, "the stack's bar is drawn");
  return now;
}

// The bar goes from where it was to where it ends, never past either end nor
// back, and its tabs stay in it.
export function assertBarGlides(paints: BarPaint[], from: BarPaint, to: BarPaint): void {
  for (const side of ["x", "y", "right"] as const) {
    const way = Math.sign(to[side] - from[side]);
    let last = from[side];
    for (const [i, p] of paints.entries()) {
      const [low, high] = [Math.min(from[side], to[side]), Math.max(from[side], to[side])];
      assert.ok(
        p[side] >= low - 1.5 && p[side] <= high + 1.5,
        `paint ${i}: ${side} ${p[side]} outside ${low}..${high}`,
      );
      assert.ok((p[side] - last) * way >= -1.5, `paint ${i}: ${side} went back, ${last} to ${p[side]}`);
      last = p[side];
    }
  }
  assertTabsInside(paints);
}

export function assertTabsInside(paints: BarPaint[]): void {
  for (const [i, p] of paints.entries()) {
    assert.ok(p.tabsLeft >= p.x - 1 && p.tabsRight <= p.right + 1, `paint ${i}: ${JSON.stringify(p)}`);
  }
}

export const barOf = (tile: Rect): { x: number; right: number } => ({
  x: tile.x,
  right: tile.x + tile.width,
});

// Stacks w2 with w1, both on the left of w3; w2, limited, is the one shown.
export async function stackBesideAnother(s: Session, flags: string[]): Promise<WindowState[]> {
  await openInTurn(s, 1);
  s.spawn("1", "0", "1", "--first-index", "3");
  await s.waitForWindows(2);
  await s.settled();
  await s.focus("test-window r1 w1");
  s.spawn("1", "0", "1", "--first-index", "2", ...flags);
  await s.waitForWindows(3);
  await s.focus(byName(await s.settled(), "w2").title);
  for (const key of ["k", "h"]) {
    if ((await s.stackThumbnails()).length === 2) break;
    await s.keys("Super_L", "Shift_L", "Alt_L", key);
    await s.settled();
  }
  await s.waitFor(
    () => s.stackThumbnails(),
    (tabs) => tabs.length === 2,
    { what: "a stack of two" },
  );
  return s.settled();
}
