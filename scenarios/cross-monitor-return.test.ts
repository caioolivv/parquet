// SPDX-License-Identifier: GPL-3.0-or-later

// Two windows side by side on monitor 0; moving the right one to the empty
// monitor 1 (Super+Alt+L) and back (Super+Alt+H) must return it to its column,
// not stack it above its old neighbor. The top bar offsets monitor 0's work
// area by 32px, so an insertion rule that compares the two frames' edges in
// absolute pixels gets it wrong.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect, shapeOf, short, treeOn } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("cross-monitor: a window moved to monitor 1 and back returns beside its neighbor", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const before = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    const [left, right] = before;
    assert.equal(right.monitor, 0);
    assert.equal(left.frame.y, right.frame.y, "the two windows start side by side");

    await s.focus(right.title);
    for (let trip = 1; trip <= 3; trip++) {
      await s.keys("Super_L", "Alt_L", "l");
      await s.waitFor(
        () => s.window(right.title),
        (w) => w.monitor === 1,
        {
          what: `trip ${trip}: ${right.title} on monitor 1`,
        },
      );
      await s.settled();
      await s.keys("Super_L", "Alt_L", "h");
      await s.waitFor(
        () => s.window(right.title),
        (w) => w.monitor === 0,
        {
          what: `trip ${trip}: ${right.title} back on monitor 0`,
        },
      );
      const after = await s.settled();
      const back = after.find((w) => w.id === right.id)!;
      const other = after.find((w) => w.id === left.id)!;
      assert.equal(rect(back.frame), rect(right.frame), `trip ${trip}: ${right.title} back in its column`);
      assert.equal(rect(other.frame), rect(left.frame), `trip ${trip}: ${left.title} kept its column`);
      assertNoOverlap(after);
    }
  });
});

test("cross-monitor: all stack members move onto an empty monitor and back beside a tile", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [, w2, w3] = (await openInTurn(s, 3)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      async () => shapeOf(treeOn(await s.snapshot(), 0), short),
      (v) => v === "V(w1, S(w2, *w3))",
    );
    const before = await s.settled();
    for (const [key, monitor, shape] of [
      ["l", 1, "S(w2, *w3)"],
      ["h", 0, "V(w1, S(w2, *w3))"],
    ] as const) {
      await s.keys("Super_L", "Alt_L", key);
      await s.waitFor(
        () => s.window(w3.title),
        (w) => w.monitor === monitor,
      );
      await s.waitFor(
        () => s.window(w2.title),
        (w) => w.monitor === monitor,
      );
      const ws = await s.settled();
      assert.equal(shapeOf(treeOn(await s.snapshot(), monitor), short), shape);
      assert.equal(await s.focusedId(), w3.id);
      assert.deepEqual(await checkInvariants(s), []);
      if (monitor === 0)
        for (const w of before) assert.deepEqual(ws.find((a) => a.id === w.id)!.frame, w.frame);
    }
  });
});
