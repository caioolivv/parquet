// SPDX-License-Identifier: GPL-3.0-or-later

// Super+Backspace floats a tiled window, centered at the size the app opened
// at (640x400 for spawn-windows.js) while the window left behind takes the
// monitor, and floats it back exactly where it was. A window whose class is
// on the float list opens floating, centered.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("float: Super+Backspace floats a window centered at its own size, and back to its tile", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    const [{ workArea }] = await s.monitors();

    await s.focus(right.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === right.id),
      {
        what: `${right.title} to float`,
      },
    );
    const floated = await s.settled();
    const r = floated.find((w) => w.id === right.id)!;
    const l = floated.find((w) => w.id === left.id)!;
    assert.equal(
      rect(r.frame),
      rect(centered({ width: 640, height: 400 }, workArea)),
      "floated, centered, natural size",
    );
    assert.equal(l.frame.width, workArea.width - 16, "the other window takes the monitor");

    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => !sn.floating.some((f) => f.id === right.id),
      {
        what: `${right.title} to tile again`,
      },
    );
    const back = await s.settled();
    assert.deepEqual(back.find((w) => w.id === right.id)!.frame, right.frame, "back in its tile");
    assert.deepEqual(back.find((w) => w.id === left.id)!.frame, left.frame, "and its neighbor in its own");
  });
});

// #160: a drop that un-floats a window has to forget the frame it was
// centered to. Floated again by a drag off a monitor with tiling off, which
// centers nothing, and moved back onto that old frame, it would otherwise look
// untouched to the shortcut and re-tile from where it was dropped.
test("float: a window dropped into the layout, floated again and moved, re-tiles from where it is", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const all = (await openInTurn(s, 3)).sort((x, y) => x.id - y.id);
    const [w, other, away] = all;
    const home = w.monitor;
    const monitors = await s.monitors();
    await s.focus(away.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((x) => x.id === away.id)!.monitor !== home,
      { what: "away on the other monitor" },
    );
    await s.keys("Shift_L", "Super_L", "t");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => (sn.noTiling?.length ?? 0) === 1,
      { what: "tiling off on the other monitor" },
    );

    // Floated from the keyboard, so centered, then dropped beside `other`.
    await s.focus(w.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === w.id),
      { what: "w floating" },
    );
    const centeredAt = (await s.settled()).find((x) => x.id === w.id)!.frame;
    const dragFrom = async (id: number, to: [number, number], ctrl = false): Promise<void> => {
      const now = (await s.settled()).find((x) => x.id === id)!;
      await s.focus(now.title);
      await s.drag(id, [now.frame.x + now.frame.width / 2, now.frame.y + 10], to, { ctrl });
    };
    const target = (await s.settled()).find((x) => x.id === other.id)!.frame;
    await dragFrom(w.id, [target.x + target.width - 40, target.y + target.height / 2], true);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.some((x) => x.id === w.id),
      { what: "w tiled by the drop" },
    );

    // Onto the monitor with tiling off, then back without Ctrl: floating,
    // where it was dropped, near the left edge.
    const there = monitors[1 - home].geometry;
    await dragFrom(w.id, [there.x + there.width / 2, there.y + 200]);
    await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((x) => x.id === w.id)!.monitor !== home,
      { what: "w on the monitor with tiling off" },
    );
    const back = monitors[home].geometry;
    const width = (await s.settled()).find((x) => x.id === w.id)!.frame.width;
    await dragFrom(w.id, [back.x + width / 2 + 20, back.y + 100]);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === w.id),
      { what: "w floating again" },
    );

    // Moved to where it was first centered, at a size that puts its middle
    // clearly right of and below the middle of `other`'s tile.
    const { workArea } = monitors[home];
    const moved = {
      x: centeredAt.x,
      y: centeredAt.y,
      width: Math.trunc(workArea.width / 2),
      height: Math.trunc(workArea.height / 2),
    };
    await s.eval(`const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === ${w.id});
      w.move_resize_frame(true, ${moved.x}, ${moved.y}, ${moved.width}, ${moved.height}); 0`);
    const before = (
      await s.waitFor(
        () => s.settled(),
        (ws) => {
          const f = ws.find((x) => x.id === w.id)!.frame;
          return f.x === moved.x && f.y === moved.y && f.width === moved.width;
        },
        { what: "w moved onto its old centered frame" },
      )
    ).find((x) => x.id === w.id)!.frame;

    await s.focus(w.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.some((x) => x.id === w.id),
      { what: "w tiled by the shortcut" },
    );
    const tile = (await s.settled()).find((x) => x.id === w.id)!.frame;
    const middle = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    assert.ok(
      middle.x >= tile.x &&
        middle.x < tile.x + tile.width &&
        middle.y >= tile.y &&
        middle.y < tile.y + tile.height,
      `tile ${rect(tile)} holds the middle of where it was, ${rect(before)}`,
    );
    assert.deepEqual(await checkInvariants(s), []);
  });
});

test("float: a window on the float list opens floating and centered", async (t) => {
  await withSession(t, {}, async (s) => {
    // spawn-windows.js runs under gjs, whose WM_CLASS is "gjs".
    await s.setSetting("float-list-wm-classes", "as", ["gjs"]);
    s.spawn("1", "0", "1");
    const [w] = await s.waitForWindows(1);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === w.id),
      {
        what: "the window to open floating",
      },
    );
    const [now] = await s.settled();
    const [{ workArea }] = await s.monitors();
    assert.equal(rect(now.frame), rect(centered({ width: 640, height: 400 }, workArea)));
    assert.equal((await s.snapshot()).tiles.length, 0, "nothing tiled");
  });
});

// A window that opens maximized has no size of its own to float at, so it gets
// a share of the work area, which can be under its minimum (GNOME Calendar).
for (const [client, flags] of [
  ["", []],
  [", slow client", ["--slow-commit", "150"]],
] as const) {
  test(`float: a window taller than its floating size is centered at its minimum${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const windows = await openInTurn(s, 2, [...flags], ["--maximized", "--min-height", "600"]);
      const last = windows.find((w) => w.title.includes("2"))!;
      await s.focus(last.title);
      await s.keys("Super_L", "BackSpace");
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.floating.some((f) => f.id === last.id),
        { what: `${last.title} to float` },
      );
      const { frame } = (await s.settled()).find((w) => w.id === last.id)!;
      const [{ workArea }] = await s.monitors();
      assert.ok(frame.height >= 600, `at its minimum, ${rect(frame)}`);
      assert.equal(rect(frame), rect(centered(frame, workArea)), "centered");
    });
  });
}
