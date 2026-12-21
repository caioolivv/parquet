// SPDX-License-Identifier: GPL-3.0-or-later

// A flip or a swap could put a window into a tile smaller than its minimum,
// where Mutter draws it over its neighbor, so the touched splits are
// re-fitted, or the change is refused when re-fitting cannot help.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { withSession } from "./lib/session.js";
import { putOnRight, resizeUntil } from "./lib/steps.js";

test("refit: Super+E refits a split whose window needs more height", async (t) => {
  await withSession(t, {}, async (s) => {
    // The second window refuses to be shorter than 600px.
    s.spawn("2", "100", "1", "--min-height", "600");
    await s.waitForWindows(2);
    const [left, tall] = await putOnRight(s, "test-window r1 w2 minh600");

    // Give the tall window the narrow quarter, then stack the pair: carried
    // over as a share of the height, that quarter is about 260px.
    await resizeUntil(s, left.title, ["Super_L", "Control_L", "l"], (w) => w.frame.width >= 1400);
    await s.keys("Super_L", "e");
    await s.waitFor(
      () => s.window(tall.title),
      (w) => w.frame.x === left.frame.x,
      {
        what: "the pair to stack",
      },
    );
    const after = await s.settled();
    const tallNow = after.find((w) => w.id === tall.id)!;
    assert.ok(tallNow.frame.height >= 600, `the tall window got ${rect(tallNow.frame)}`);
    assertNoOverlap(after);
  });
});

test("refit: a swap into a too-narrow tile refits the split", async (t) => {
  await withSession(t, {}, async (s) => {
    // The second window refuses to be narrower than 700px.
    s.spawn("2", "100", "1", "--min-width", "700");
    await s.waitForWindows(2);
    const [narrow, wide] = await putOnRight(s, "test-window r1 w2 min700");

    // Shrink the left tile to about 370px, then swap the wide window into it.
    await resizeUntil(s, narrow.title, ["Super_L", "Control_L", "h"], (w) => w.frame.width <= 400);
    await s.focus(wide.title);
    await s.keys("Super_L", "Shift_L", "h");
    await s.waitFor(
      () => s.window(wide.title),
      (w) => w.frame.x < narrow.frame.x + 50,
      {
        what: "the swap",
      },
    );
    const after = await s.settled();
    const wideNow = after.find((w) => w.id === wide.id)!;
    assert.ok(wideNow.frame.width >= 700, `the 700px-minimum window got ${rect(wideNow.frame)}`);
    assertNoOverlap(after);
  });
});

// The drag-and-drop swap shares trySwap with the keyboard: dropped on the
// center of the narrow tile, the wide window swaps into it and the split
// refits.
test("refit: a drag swap into a too-narrow tile refits the split", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--min-width", "700");
    await s.waitForWindows(2);
    const [narrow, wide] = await putOnRight(s, "test-window r1 w2 min700");
    await resizeUntil(s, narrow.title, ["Super_L", "Control_L", "h"], (w) => w.frame.width <= 400);
    const small = await s.window(narrow.title);

    const center = (r: { x: number; y: number; width: number; height: number }): [number, number] => [
      r.x + Math.floor(r.width / 2),
      r.y + Math.floor(r.height / 2),
    ];
    const mark = s.logMark();
    await s.drag(wide.id, center((await s.window(wide.title)).frame), center(small.frame));
    await s.waitForLog(/drag end: .* -> swap/, mark);
    const after = await s.waitFor(
      () => s.settled(),
      (ws) => ws.find((w) => w.id === wide.id)!.frame.x < small.frame.x + 50,
      {
        what: "the swap",
      },
    );
    const wideNow = after.find((w) => w.id === wide.id)!;
    assert.ok(wideNow.frame.width >= 700, `the 700px-minimum window got ${rect(wideNow.frame)}`);
    assertNoOverlap(after);
  });
});
