// SPDX-License-Identifier: GPL-3.0-or-later

// Super+Backspace floats a tiled window, centered at the size the app opened
// at (640x400 for spawn-windows.js) while the window left behind takes the
// monitor, and floats it back exactly where it was. A window whose class is
// on the float list opens floating, centered.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { type Rect, withSession } from "./lib/session.js";

const centered = (size: { width: number; height: number }, area: Rect): Rect => ({
  x: area.x + Math.trunc((area.width - size.width) / 2),
  y: area.y + Math.trunc((area.height - size.height) / 2),
  width: size.width,
  height: size.height,
});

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
