// SPDX-License-Identifier: GPL-3.0-or-later

// PR-33: Mutter's auto-maximize maximizes a new window that covers over 80%
// of the work area's area. A pre-emptive unmaximize() at window-created,
// meant to undo it, flipped the maximize flags before the client had
// answered, and the placement went into the in-flight configure: a new
// window was drawn at nearly full screen and shrank into its tile over a
// dozen frames.
//
// The user's own session has auto-maximize off, so this was thought to be
// manual-only; the sandbox runs with schema defaults, where it is on, and
// `spawn --size` opens a window large enough to trigger it. A sole window
// does not show it (its tile is nearly the auto-maximized size, and PR-33's
// parent passes that case), so the window under test opens beside another.
//
// It is also of an app the extension has not seen: since PR-81 another would
// open at its tile, which is too small to be auto-maximized.
//
// Checked on PR-33's parent (with GNOME 51 added to its metadata): the
// window is drawn outside its rest rectangle on 10+ paints. One paint
// remains today: that is PR-54 (spawn-flash's maximized-at-creation case),
// so it is allowed here and this scenario guards against the long flash.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol && a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol && a.y + a.height <= b.y + b.height + tol;

test("auto-maximize: a window auto-maximized at creation is tiled without a long flash", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1");
    await s.waitForWindows(1);
    await s.settled();

    // Watches Mutter itself for the auto-maximize, so the check does not
    // depend on what the extension logs.
    await s.eval(`global._autoMaximized = false;
      global._autoMaximizeProbe = global.display.connect("window-created", (_d, w) => {
        const seen = () => { if (w.maximized_horizontally) global._autoMaximized = true; };
        seen();
        w.connect("notify::maximized-horizontally", seen);
      });
      0`);
    await s.traceStart();
    s.spawn("1", "0", "1", "--size", "1800x1000", "--app-id", "org.parquet.Large");
    const ws = await s.waitForWindows(2);
    const w = ws.find((x) => x.title.includes("size1800x1000"));
    assert.ok(w, "the large window did not open");
    // The outcome is asserted first and the case under test last, so a
    // regression reports what went wrong rather than a missing precondition.
    const after = await s.settled();
    const lines = await s.traceStop();

    const now = after.find((x) => x.id === w.id)!;
    assert.equal(now.maximized, false, `${w.title} was left maximized`);
    assertNoOverlap(after);

    // The trace's drawn rectangles include the client's shadow, so the
    // reference is where the window is drawn at rest, as in spawn-flash.
    const drawn = parseTrace(lines).filter((e) => e.id === w.id);
    assert.ok(drawn.length > 0, `no trace lines for ${w.title}`);
    const rest = drawn[drawn.length - 1].drawn;
    const outside = drawn
      .filter((d) => d.opacity > 0 && !inside(d.drawn, rest))
      .map((d) => `${d.ms}ms #${d.paint}: ${rect(d.drawn)} op=${d.opacity}`);
    // One paint is PR-54's flash; make this `=== 0` when PR-54 lands.
    assert.ok(outside.length <= 1, `${w.title} drawn outside ${rect(rest)}:\n${outside.join("\n")}`);

    assert.deepEqual(await checkInvariants(s), []);
    const autoMaximized = await s.eval<boolean>(`global.display.disconnect(global._autoMaximizeProbe);
      global._autoMaximized`);
    assert.ok(
      autoMaximized,
      "Mutter did not auto-maximize the window: the case under test did not happen",
    );
  });
});
