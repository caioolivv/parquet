// SPDX-License-Identifier: GPL-3.0-or-later

// PR-38: Super+E moves the focused window a quarter turn clockwise around its
// neighbor, where it used to flip between two places only.

import { test } from "node:test";

import { assertNoOverlap } from "./lib/assert.js";
import { withSession, type WindowState } from "./lib/session.js";

test("rotate: Super+E rotates the focused window clockwise around its neighbor", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const [a, b] = (await s.settled()).sort((x, y) => x.frame.x - y.frame.x);
    await s.focus(a.title);

    const side = (w: WindowState, other: WindowState): string => {
      if (w.frame.x !== other.frame.x) return w.frame.x < other.frame.x ? "left" : "right";
      return w.frame.y < other.frame.y ? "above" : "below";
    };
    // a starts on the left.
    for (const want of ["above", "right", "below", "left"]) {
      await s.keys("Super_L", "e");
      await s.waitFor(
        () => s.settled(),
        (ws) => side(ws.find((w) => w.id === a.id)!, ws.find((w) => w.id === b.id)!) === want,
        { what: `the focused window ${want} of its neighbor` },
      );
      assertNoOverlap(await s.settled());
    }
  });
});
