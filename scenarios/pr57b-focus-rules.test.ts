// PR-57b: focus mode's interaction rules, which replace PR-57a's safe
// defaults (where a new window, a move, a monitor change or a lock simply
// ended the mode).
//
// Each scenario but one (the centred window maximizing, which PR-57a already
// allowed) fails on PR-57a (98d4497) on its outcome: there the mode is off,
// or the window is not where the rule puts it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { assertFocusMode, toggle, waitForCentred, waitForMode } from "./lib/focus.js";
import { withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

function inside(a: { x: number; y: number; width: number; height: number }, b: typeof a, tol = 2): boolean {
  return a.x >= b.x - tol && a.y >= b.y - tol &&
    a.x + a.width <= b.x + b.width + tol && a.y + a.height <= b.y + b.height + tol;
}

// A new window becomes the centred one, drawn there from its first visible
// frame (no flash at a square or at its own size), and the one it replaces
// takes the first slot of the strip.
test("PR-57b: a new window opens centred, and the old centred window takes the first slot", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("3", "100", "1");
    const ws = await s.waitForWindows(3);
    await s.settled();
    const first = ws.find((w) => w.title.endsWith("w1"))!;
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, first.id);

    await s.traceStart();
    s.spawn("1", "0", "1");
    const now = await s.waitForWindows(4);
    const added = now.find((w) => !ws.some((x) => x.id === w.id))!;
    await waitForCentred(s, added.id);
    await assertFocusMode(s, added.id);
    const lines = await s.traceStop();

    const mode = (await s.snapshot()).focusMode![0];
    assert.equal(mode.thumbnails[0].id, first.id, "the old centred window takes the first slot");
    assert.equal(await s.focusedId(), added.id, "the new window has focus");

    // From its first visible frame, the new window is only ever drawn inside
    // where it rests: the centred frame.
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
