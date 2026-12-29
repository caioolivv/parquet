// SPDX-License-Identifier: GPL-3.0-or-later

// The bar of a stack that shows a window smaller than its tile stays on the
// tile while an edge of that window is dragged, whether or not the drag lays
// anything out, and goes along when the stack itself is dragged (#109).

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect, tileFor } from "./lib/assert.js";
import {
  assertBarGlides,
  assertCentered,
  bar,
  barOf,
  type BarPaint,
  byName,
  LIMITED,
  middleOf,
  PROBE,
  ROTATE,
  SLOW,
  stackBesideAnother,
  STOP,
  W2,
} from "./lib/max-size.js";
import { type Rect, type Session, withSession } from "./lib/session.js";

// Drags one edge of w2, shown by a stack, 80px into the window, and checks the
// bar at every paint: on its tile, or on its way to the tile the drag leaves.
async function dragStackEdge(s: Session, op: "RESIZING_E" | "RESIZING_W" | "RESIZING_N"): Promise<Rect> {
  const w = byName(await s.settled(), "w2");
  await assertCentered(s, w, `before ${op}`);
  const from = await bar(s);
  const { x, y, width, height } = w.frame;
  const [start, end]: Array<[number, number]> = {
    RESIZING_E: [
      [x + width - 1, y + 200],
      [x + width - 81, y + 200],
    ],
    RESIZING_W: [
      [x, y + 200],
      [x + 80, y + 200],
    ],
    RESIZING_N: [
      [x + Math.round(width / 2), y],
      [x + Math.round(width / 2), y + Math.round(height / 4)],
    ],
  }[op] as Array<[number, number]>;
  const mark = s.logMark();
  await s.eval(PROBE);
  await s.eval(`globalThis.__parquetSizes = new Set();
    globalThis.__parquetSizesId = global.stage.connect("after-paint", () => {
      const f = global.display.focus_window.get_frame_rect();
      __parquetSizes.add(f.width + "x" + f.height);
    }); 0`);
  await s.drag(w.id, start, end, { op, steps: 20, stepMs: 16 });
  await s.waitForLog(/resize end/, mark);
  const ws = await s.settled();
  const sizes = await s.eval<number>("global.stage.disconnect(__parquetSizesId); __parquetSizes.size");
  const paints = await s.eval<BarPaint[]>(STOP);
  assert.ok(sizes > 2, `${op}: the window followed the pointer`);
  const after = await assertCentered(s, byName(ws, "w2"), `after ${op}`);
  const to = await bar(s);
  assert.deepEqual({ x: to.x, right: to.right }, barOf(after), `${op}: the bar is on the tile`);
  assertBarGlides(paints, from, to);
  return after;
}

for (const animations of [true, false]) {
  for (const [client, slow] of [
    ["window", []],
    ["slow window", SLOW],
  ] as const) {
    test(`max size: a stack's bar stays on the tile while an edge of its ${client} is dragged, animations ${animations ? "on" : "off"}`, async (t) => {
      await withSession(t, {}, async (s) => {
        await stackBesideAnother(s, [...LIMITED, ...slow]);
        await s.setAnimations(animations);
        const tile = async (): Promise<Rect> => tileFor(await s.snapshot(), (await s.window(W2)).id)!;
        const rearranged = async (chord: string[], what: string): Promise<Rect> => {
          const was = rect(await tile());
          await s.focus(W2);
          await s.keys(...chord);
          await s.waitFor(tile, (now) => rect(now) !== was, { what });
          await s.settled();
          return tile();
        };
        let was = await tile();
        let now = await dragStackEdge(s, "RESIZING_E");
        assert.ok(now.width < was.width - 10, "the right edge moved the split");

        was = await rearranged(["Super_L", "Shift_L", "l"], "the stack on the right");
        now = await dragStackEdge(s, "RESIZING_W");
        assert.ok(now.width < was.width - 10, "the left edge moved the split");
        // Nothing above: no split moves, so nothing is laid out until the release.
        was = now;
        now = await dragStackEdge(s, "RESIZING_N");
        assert.equal(rect(now), rect(was), "the top edge of the screen moves nothing");

        was = await rearranged(ROTATE, "the stack below");
        now = await dragStackEdge(s, "RESIZING_N");
        assert.ok(now.height < was.height - 10, "the top edge moved the split");
      });
    });
  }
}

for (const [client, slow] of [
  ["window", []],
  ["slow window", SLOW],
] as const) {
  test(`max size: a stack dragged by its bar and dropped back takes the bar along, with a ${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const ws = await stackBesideAnother(s, [...LIMITED, ...slow]);
      const id = byName(ws, "w2").id;
      const room = await assertCentered(s, byName(ws, "w2"), "before");
      const from = await bar(s);
      // On its tab, clear of any notification. By hand: drag() begins a window's grab.
      const tab = (await s.stackThumbnails()).find((b) => b.id === id)!.rect;
      const [x, y] = [Math.round(tab.x + tab.width * 0.2), Math.round(tab.y + tab.height / 2)];
      await s.pointTo(x, y);
      await s.waitFor(
        () =>
          s.eval<boolean>(`global.window_group.get_children().flatMap(a => a.get_children())
          .find(a => a.name === "parquet-stack:${id}")?.hover === true`),
        Boolean,
        { what: "the pointer over the tab" },
      );
      await s.eval(`global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(),
      imports.gi.Clutter.BUTTON_PRIMARY, imports.gi.Clutter.ButtonState.PRESSED); 0`);
      await s.waitFor(
        () => s.eval<boolean>(`global.stage.get_grab_actor()?.name === "parquet-stack-strip"`),
        Boolean,
        { what: "the bar to hold the pointer" },
      );
      await s.pointTo(x + 60, y + 40);
      await s.pointTo(x + 120, y + 80);
      await s.waitFor(
        async () => ({ bar: await bar(s), frame: (await s.windows()).find((w) => w.id === id)!.frame }),
        (now) => now.frame.x === middleOf(room, now.frame).x + 120 && Math.abs(now.bar.x - from.x - 120) <= 1,
        { what: "the window and the bar to follow the pointer" },
      );
      await s.eval(`global._testPtr.notify_button(imports.gi.GLib.get_monotonic_time(),
      imports.gi.Clutter.BUTTON_PRIMARY, imports.gi.Clutter.ButtonState.RELEASED); 0`);
      const after = await s.settled();
      await assertCentered(s, byName(after, "w2"), "dropped");
      const to = await bar(s);
      assert.deepEqual([to.x, to.y, to.right], [from.x, from.y, from.right], "the bar is back on its tile");
    });
  });
}
