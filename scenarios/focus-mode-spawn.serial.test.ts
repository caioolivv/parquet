// SPDX-License-Identifier: GPL-3.0-or-later

// How a window that appears with focus mode on is drawn. Split from
// focus-mode-events.test.ts because it traces frames, so it runs in the serial
// group.
//
// It fails on its outcome if opening a window leaves focus mode off.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { assertFocusMode, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace } from "./lib/trace.js";

function inside(a: { x: number; y: number; width: number; height: number }, b: typeof a, tol = 2): boolean {
  return (
    a.x >= b.x - tol &&
    a.y >= b.y - tol &&
    a.x + a.width <= b.x + b.width + tol &&
    a.y + a.height <= b.y + b.height + tol
  );
}

// A new window becomes the centered one, drawn there from its first visible
// frame (no flash at a square or at its own size), and the one it replaces
// takes the first slot of the strip.
test("focus mode: a new window opens centered, and the old centered window takes the first slot", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 3);
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, first.id);

    await s.traceStart();
    s.spawn("1", "0", "1");
    const now = await s.waitForWindows(4);
    const added = now.find((w) => !ws.some((x) => x.id === w.id))!;
    await waitForCentered(s, added.id);
    await assertFocusMode(s, added.id);
    const lines = await s.traceStop();

    const mode = (await s.snapshot()).focusMode![0];
    assert.equal(mode.thumbnails[0].id, first.id, "the old centered window takes the first slot");
    assert.equal(await s.focusedId(), added.id, "the new window has focus");

    // From its first visible frame, the new window is only ever drawn inside
    // where it rests: the centered frame.
    const mine = parseTrace(lines).filter((e) => e.id === added.id);
    const actor = mine.filter((e) => e.layer === "actor");
    assert.ok(actor.length > 0, "no trace lines for the new window");
    const rest = actor[actor.length - 1].drawn;
    const outside = mine
      .filter((e) => e.opacity > 0 && !inside(e.drawn, rest))
      .map((e) => `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.drawn)} op=${e.opacity}`);
    assert.deepEqual(outside, [], `the new window drawn outside ${rect(rest)}`);
  });
});
