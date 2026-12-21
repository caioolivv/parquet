// SPDX-License-Identifier: GPL-3.0-or-later

// Two windows side by side on monitor 0; moving the right one to the empty
// monitor 1 (Super+Alt+L) and back (Super+Alt+H) must return it to its column,
// not stack it above its old neighbor. The top bar offsets monitor 0's work
// area by 32px, so an insertion rule that compares the two frames' edges in
// absolute pixels gets it wrong.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { withSession } from "./lib/session.js";

test("cross-monitor: a window moved to monitor 1 and back returns beside its neighbour", async (t) => {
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
