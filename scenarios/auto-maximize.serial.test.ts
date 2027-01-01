// SPDX-License-Identifier: GPL-3.0-or-later

// A new window that Mutter auto-maximizes must be tiled without a long flash
// (see docs/mutter.md, "Maximize and fullscreen"). The window under test opens
// beside another, since a sole window's tile is nearly the auto-maximized
// size, and is of an unseen app: a known one is pre-sized too small to trigger
// it. One drawn paint outside the rest rectangle is allowed (see spawn-flash).

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertNoOverlap, rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { setMutterSetting } from "./lib/mutter-settings.js";
import { type Rect, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const inside = (a: Rect, b: Rect, tol = 2): boolean =>
  a.x >= b.x - tol &&
  a.y >= b.y - tol &&
  a.x + a.width <= b.x + b.width + tol &&
  a.y + a.height <= b.y + b.height + tol;

test("auto-maximize: a window auto-maximized at creation is tiled without a long flash", async (t) => {
  await withSession(t, {}, async (s) => {
    // Parquet turns it off; a user can turn it back on.
    await setMutterSetting(s, "auto-maximize", true);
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
    // One paint is the known single-frame flash; tighten to `=== 0` once it is fixed.
    assert.ok(outside.length <= 1, `${w.title} drawn outside ${rect(rest)}:\n${outside.join("\n")}`);

    assert.deepEqual(await checkInvariants(s), []);
    const autoMaximized = await s.eval<boolean>(`global.display.disconnect(global._autoMaximizeProbe);
      global._autoMaximized`);
    assert.ok(autoMaximized, "Mutter did not auto-maximize the window: the case under test did not happen");
  });
});
