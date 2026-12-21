// SPDX-License-Identifier: GPL-3.0-or-later

// In a 70/30 split, Super+Alt+H/L toward the sibling must make the windows
// trade places and each keep its size, and moving back must restore the layout
// exactly. Exchanging the windows but leaving the tiles where they were would
// make the wide window the narrow one (1332px before, 564px after): move
// behaving like swap.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap } from "./lib/assert.js";
import { withSession } from "./lib/session.js";
import { resizeUntil } from "./lib/steps.js";

test("move: moving past a sibling keeps both windows' sizes", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);

    // Grow the left window to about 70% with Super+Ctrl+L, a step at a time.
    await resizeUntil(s, left.title, ["Super_L", "Control_L", "l"], (w) => w.frame.width >= 1300);
    const wide = await s.window(left.title);
    const narrow = await s.window(right.title);

    await s.keys("Super_L", "Alt_L", "l");
    const moved = await s.waitFor(
      () => s.window(left.title),
      (w) => w.frame.x > wide.frame.x,
      {
        what: `${left.title} to move right`,
      },
    );
    const after = await s.settled();
    const movedNow = after.find((w) => w.id === moved.id)!;
    const otherNow = after.find((w) => w.id === narrow.id)!;
    assert.equal(movedNow.frame.width, wide.frame.width, "the wide window stays wide");
    assert.equal(otherNow.frame.width, narrow.frame.width, "the narrow window stays narrow");
    assert.ok(otherNow.frame.x < movedNow.frame.x, "the windows traded places");
    assertNoOverlap(after);

    await s.keys("Super_L", "Alt_L", "h");
    await s.waitFor(
      () => s.window(left.title),
      (w) => w.frame.x === wide.frame.x,
      {
        what: `${left.title} to move back`,
      },
    );
    const back = await s.settled();
    assert.deepEqual(
      back.find((w) => w.id === wide.id)!.frame,
      wide.frame,
      "moving back restores the wide window",
    );
    assert.deepEqual(back.find((w) => w.id === narrow.id)!.frame, narrow.frame, "and the narrow one");
  });
});
