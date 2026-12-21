// SPDX-License-Identifier: GPL-3.0-or-later

// Super+Backspace works on a window in focus mode (#79): the window leaves the
// strip, is centered on its monitor and drawn above the window that takes the
// center; floating it again brings it back to the focus-mode strip.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFocusMode, toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

test("float: the centered window of focus mode floats centered above the new center", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 3)).sort((x, y) => x.id - y.id);
    const [a, b, c] = ws;
    await s.focus(c.title);
    await toggle(s);
    await waitForMode(s, true);
    await assertFocusMode(s, c.id);
    const [{ workArea }] = await s.monitors();

    await s.keys("Super_L", "BackSpace");
    const snap = await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === c.id),
      { what: `${c.title} to float` },
    );
    const mode = snap.focusMode![0];
    assert.notEqual(mode.centered.id, c.id, "another window took the center");
    assert.deepEqual(
      mode.thumbnails.map((x) => x.id).sort(),
      [a.id, b.id].filter((id) => id !== mode.centered.id),
      "the strip dropped the floated window",
    );
    const after = await assertFocusMode(s, mode.centered.id);
    const floated = after.find((w) => w.id === c.id)!;
    assert.ok(floated.actor?.visible, "the floated window is shown");
    const mid = {
      x: floated.frame.x + floated.frame.width / 2,
      y: floated.frame.y + floated.frame.height / 2,
    };
    assert.ok(Math.abs(mid.x - (workArea.x + workArea.width / 2)) <= 1, "centered horizontally");
    assert.ok(Math.abs(mid.y - (workArea.y + workArea.height / 2)) <= 1, "centered vertically");
    const order = (await s.windows()).map((w) => w.id);
    assert.ok(
      order.indexOf(c.id) > order.indexOf(mode.centered.id),
      "the floated window is above the centered one",
    );
    assert.deepEqual(await checkInvariants(s), [], "invariants");

    // Floating it again joins it to the mode, centered because it has focus.
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => !sn.floating.some((f) => f.id === c.id) && sn.focusMode?.[0]?.centered.id === c.id,
      { what: `${c.title} back in focus mode, centered` },
    );
    await assertFocusMode(s, c.id);
  });
});

test("float: floating one of two windows in focus mode ends the mode", async (t) => {
  await withSession(t, {}, async (s) => {
    const [a, b] = (await openInTurn(s, 2)).sort((x, y) => x.id - y.id);
    await s.focus(a.title);
    await toggle(s);
    await waitForMode(s, true);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.floating.some((f) => f.id === a.id),
      { what: `${a.title} to float` },
    );
    await waitForMode(s, false);
    const ws = await s.settled();
    assert.ok(ws.find((w) => w.id === b.id)!.actor?.visible, "the other window is shown");
    assert.deepEqual(await checkInvariants(s), [], "invariants");
  });
});
