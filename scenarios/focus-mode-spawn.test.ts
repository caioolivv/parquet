// SPDX-License-Identifier: GPL-3.0-or-later

// How a window that appears with focus mode on is drawn. Split from
// focus-mode-events.test.ts because it traces frames.
//
// It fails on its outcome if opening a window leaves focus mode off.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertCommittedInTime, rect } from "./lib/assert.js";
import { assertFocusMode, center, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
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
// frame (no flash at its initial size), and the one it replaces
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
    assert.ok(
      actor.some((e) => e.opacity > 0),
      "new window visibly painted",
    );
    const rest = actor[actor.length - 1].drawn;
    const outside = mine
      .filter((e) => e.opacity > 0 && !inside(e.drawn, rest))
      .map((e) => `${e.ms}ms #${e.paint}: ${e.layer} ${rect(e.drawn)} op=${e.opacity}`);
    assert.deepEqual(outside, [], `the new window drawn outside ${rect(rest)}`);
  });
});

// A slow client promotes from its own aspect ratio, and the old centered
// window keeps the frame it had on screen (#104).
test("focus mode: a slow thumbnail promotes from its retained frame", async (t) => {
  await withSession(t, {}, async (s) => {
    const before = await openInTurn(s, 3, ["--slow-commit", "90"]);
    const first = before[0];
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    const on = await assertFocusMode(s, first.id);
    const thumb = (await s.thumbnails())[0];
    assert.deepEqual(on.find((w) => w.id === thumb.id)!.frame, before.find((w) => w.id === thumb.id)!.frame);
    const centered = on.find((w) => w.id === first.id)!.frame;
    const mark = s.logMark();
    await s.click(...center(thumb.rect));
    await waitForCentered(s, thumb.id);
    const after = await assertFocusMode(s, thumb.id);
    assert.deepEqual(after.find((w) => w.id === thumb.id)!.frame, centered, "promoted at the centered size");
    assert.deepEqual(after.find((w) => w.id === first.id)!.frame, centered, "demoted at the retained size");
    assertCommittedInTime(s.logSince(mark));
    await toggle(s);
    await waitForMode(s, false);
    for (const w of await s.settled())
      assert.deepEqual(w.frame, before.find((x) => x.id === w.id)!.frame, `${w.title} back on its tile`);
  });
});

// An unfocused window joins the strip at the size its client chose (#104).
test("focus mode: a window opened directly into the strip keeps its initial size", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = await openInTurn(s, 2);
    const first = ws[0];
    await s.focus(first.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, first.id);

    // Prevent an unrelated application from stealing focus on opening.
    await s.eval(`new imports.gi.Gio.Settings({ schema_id: "org.gnome.desktop.wm.preferences" })
      .set_string("focus-new-windows", "strict"); 0`);
    await s.keys("Shift_L");
    s.spawn("1", "0", "1", "--first-index", "3", "--app-id", "org.parquet.Background", "--size", "720x360");
    const added = (await s.waitForWindows(3)).find((w) => !ws.some((x) => x.id === w.id))!;
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.focusMode?.[0]?.thumbnails.some((w) => w.id === added.id) ?? false,
      { what: "the newly opened window in the strip" },
    );
    const on = await assertFocusMode(s, first.id);
    const hidden = on.find((w) => w.id === added.id)!;
    assert.equal(hidden.frame.width, 720, "the initial width is retained");
    assert.equal(hidden.frame.height, 360, "the initial height is retained");
    await s.click(...center((await s.thumbnails()).find((w) => w.id === added.id)!.rect));
    await waitForCentered(s, added.id);
    await assertFocusMode(s, added.id);
  });
});
