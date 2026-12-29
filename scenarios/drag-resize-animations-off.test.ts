// SPDX-License-Identifier: GPL-3.0-or-later

// #261: with GNOME's animations off, dragging a tiled window's edge resizes
// only that window. The others take their new size once, at the release.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkInvariants } from "./lib/invariants.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const TRAVEL = 200;

const CLIENTS = [
  ["", []],
  [" (slow client)", ["--slow-commit", "70"]],
] as const;

const byPlace = (ws: WindowState[]): WindowState[] =>
  [...ws].sort((a, b) => a.frame.x - b.frame.x || a.frame.y - b.frame.y);

const size = (f: { x: number; y: number; width: number; height: number }): string =>
  `${f.width}x${f.height}+${f.x}+${f.y}`;

// Drags the right (or top) edge of `w` by `by` and returns the frames each window was
// painted at, in order and without repeats, from the grab to rest.
async function dragEdge(
  s: Session,
  w: WindowState,
  by: number,
  op = "RESIZING_E",
): Promise<Map<number, string[]>> {
  await s.focus(w.title);
  await s.settled();
  const right = op === "RESIZING_E";
  const x = right ? w.frame.x + w.frame.width - 1 : w.frame.x + Math.round(w.frame.width / 2);
  const y = right ? w.frame.y + Math.round(w.frame.height / 2) : w.frame.y;
  const to: [number, number] = right ? [x + by, y] : [x, y + by];
  const mark = s.logMark();
  await s.traceStart();
  await s.drag(w.id, [x, y], to, { op, steps: 20, stepMs: 16 });
  await s.waitForLog(/resize end/, mark);
  await s.settled();
  const painted = new Map<number, string[]>();
  for (const e of parseTrace(await s.traceStop())) {
    if (e.layer !== "actor" || !e.frame) continue;
    const frames = painted.get(e.id) ?? [];
    if (frames.at(-1) !== size(e.frame)) frames.push(size(e.frame));
    painted.set(e.id, frames);
  }
  return painted;
}

for (const [client, args] of CLIENTS) {
  test(`drag-resize: with animations off the other windows wait for the release${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("3", "100", "1", ...args);
      await s.waitForWindows(3);
      await s.settled();
      await s.setAnimations(false);

      for (const dx of [TRAVEL, -TRAVEL]) {
        const [left, ...others] = byPlace(await s.settled());
        const painted = await dragEdge(s, left, dx);
        // A slow client commits only a few sizes while the edge moves.
        assert.ok(painted.get(left.id)!.length > 2, `${left.title} followed the pointer`);
        for (const { id, title, frame } of others) {
          const frames = painted.get(id)!;
          assert.equal(frames[0], size(frame), `${title} starts at its tile`);
          assert.equal(frames.length, 2, `${title} changed once: ${frames.join(" ")}`);
        }
        const after = byPlace(await s.settled());
        // The release reads the last size the client committed, so a slow one
        // ends short of the pointer, whatever the animation setting.
        const grown = (after[0].frame.width - left.frame.width) * Math.sign(dx);
        assert.ok(
          grown <= TRAVEL + 12 && grown >= (args.length > 0 ? TRAVEL / 4 : TRAVEL - 12),
          `${left.title} keeps the size it was dragged to: changed by ${grown}`,
        );
        assert.deepEqual(await checkInvariants(s), []);
      }
    });
  });
}

// Past the neighbor's minimum the dragged window covers it, and comes back
// to the split's bound at the release.
test("drag-resize: with animations off a neighbor's minimum still bounds the release", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--min-width", "800");
    await s.waitForWindows(2);
    await s.setAnimations(false);
    const [left, right] = byPlace(await s.settled());
    const painted = await dragEdge(s, left, 500);
    assert.equal(painted.get(right.id)!.length, 2, `${right.title} changed once`);
    const [l, r] = byPlace(await s.settled());
    assert.ok(r.frame.width >= 800 && l.frame.x + l.frame.width <= r.frame.x, "they fit side by side");
    assert.deepEqual(await checkInvariants(s), []);
  });
});

// The dragged stack's bar follows its own window; no relayout moves it.
for (const [client, args] of CLIENTS) {
  test(`drag-resize: with animations off a stack's tab bar follows the dragged edge${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      // One at a time: three slow ones at once can take the focus, and so
      // their tiles, in another order.
      for (const n of [1, 2, 3]) {
        s.spawn("1", "0", "1", "--first-index", String(n), ...args);
        await s.waitForWindows(n);
        await s.settled();
      }
      const [, , lower] = byPlace(await s.settled());
      await s.focus(lower.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "k");
      await s.waitFor(
        () => s.stackThumbnails(),
        (tabs) => tabs.length === 2,
        { what: "a stack of two" },
      );
      await s.setAnimations(false);
      await s.settled();
      const shown = (await s.windows()).find((w) => w.id === lower.id)!;
      await s.eval(`(() => {
      const strip = global.window_group.get_children().find((a) => a.name === "parquet-stack-strip");
      const bar = strip.get_children().find((a) => a.name === "parquet-stack-bar");
      const window = global.display.focus_window;
      globalThis.__bars = [];
      globalThis.__barsId = global.stage.connect("after-paint", () => {
        const f = window.get_frame_rect();
        const e = bar.get_transformed_extents();
        __bars.push([Math.round(e.get_x()) - f.x, Math.round(e.get_width()) - f.width, f.width]);
      });
      return 0;
    })()`);
      const x = shown.frame.x;
      const y = shown.frame.y + 200;
      const mark = s.logMark();
      await s.drag(shown.id, [x, y], [x - TRAVEL, y], { op: "RESIZING_W", steps: 20, stepMs: 16 });
      await s.waitForLog(/resize end/, mark);
      await s.settled();
      const bars = await s.eval<number[][]>("global.stage.disconnect(__barsId); __bars");
      assert.ok(new Set(bars.map(([, , width]) => width)).size > 2, "the window followed the pointer");
      for (const [dx, dw] of bars)
        assert.ok(Math.abs(dx) <= 1 && Math.abs(dw) <= 1, `bar off by ${dx}, ${dw}`);
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

// w1 | (w2 / w3): a split inside another. The window outside it must not move.
test("drag-resize: with animations off a top edge moves one neighbor, at the release", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const right = byPlace(await s.settled())[1];
    await s.focus(right.title);
    s.spawn("1", "100", "1", "--first-index", "3");
    await s.waitForWindows(3);
    await s.settled();
    const [w1, w2, w3] = byPlace(await s.windows());
    await s.setAnimations(false);
    const painted = await dragEdge(s, w3, -120, "RESIZING_N");
    assert.ok(painted.get(w3.id)!.length > 2, `${w3.title} followed the pointer`);
    assert.equal(painted.get(w2.id)!.length, 2, `${w2.title} changed once`);
    assert.equal(painted.get(w1.id)!.length, 1, `${w1.title} never changed`);
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("drag-resize: with animations on the other windows follow the edge", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [left, right] = byPlace(await s.settled());
    const painted = await dragEdge(s, left, TRAVEL);
    assert.ok(painted.get(right.id)!.length > 3, `${right.title} followed`);
  });
});
