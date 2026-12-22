// SPDX-License-Identifier: GPL-3.0-or-later

// Super+Ctrl+H/J/K/L must stop at the neighbor's minimum size. Moving the
// split ratio by the resize step up to 0.9 whatever the windows could take would
// let the focused window keep growing over the neighbor once it reached its
// minimum, and the neighbor, refusing the smaller tile, would be pushed past
// the monitor edge.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { withSession } from "./lib/session.js";
import { putOnRight } from "./lib/steps.js";

test("min-size resize: keyboard resize stops at the neighbor's minimum width", async (t) => {
  await withSession(t, {}, async (s) => {
    // The second window refuses to be narrower than 800px.
    s.spawn("2", "100", "1", "--min-width", "800");
    await s.waitForWindows(2);
    const [left, right] = await putOnRight(s, "test-window r1 w2 min800");

    // Grow the left window well past the point where the right one is at its
    // minimum (948 -> 800 takes two steps). A press beyond it must change
    // nothing; at rest after each, the windows must still fit side by side.
    await s.focus(left.title);
    for (let press = 1; press <= 6; press++) {
      await s.keys("Super_L", "Control_L", "l");
      const ws = await s.settled();
      const r = ws.find((w) => w.id === right.id)!;
      assert.ok(
        r.frame.x + r.frame.width <= 1920,
        `press ${press}: ${right.title} pushed off screen: ${rect(r.frame)}`,
      );
      assertNoOverlap(ws);
    }
    const r = await s.window(right.title);
    assert.ok(r.frame.width >= 800, `${right.title} below its minimum: ${rect(r.frame)}`);
  });
});

// The same bound for the mouse: DragController's tick bounds the ratio by
// the same minimum sizes. Driven with Session.drag, which starts the resize
// grab on the left window's right edge the way the shell would.
test("min-size resize: drag-resize stops at the neighbor's minimum width", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1", "--min-width", "800");
    await s.waitForWindows(2);
    const [left, right] = await putOnRight(s, "test-window r1 w2 min800");

    const edge = left.frame.x + left.frame.width - 1;
    const y = left.frame.y + Math.floor(left.frame.height / 2);
    const mark = s.logMark();
    // Far past where the right window reaches its minimum (x = 1912 - 800).
    await s.drag(left.id, [edge, y], [1700, y], { op: "RESIZING_E" });
    await s.waitForLog(/resize end/, mark);
    const ws = await s.settled();
    const l = ws.find((w) => w.id === left.id)!;
    const r = ws.find((w) => w.id === right.id)!;
    assert.ok(l.frame.width > left.frame.width, `${left.title} did not grow: ${rect(l.frame)}`);
    assert.ok(r.frame.width >= 800, `${right.title} below its minimum: ${rect(r.frame)}`);
    assert.ok(r.frame.x + r.frame.width <= 1920, `${right.title} pushed off screen: ${rect(r.frame)}`);
    assertNoOverlap(ws);
  });
});
