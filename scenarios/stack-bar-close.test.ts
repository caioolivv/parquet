// SPDX-License-Identifier: GPL-3.0-or-later

// Closing the shown window of a stack leaves its tab bar visible after the
// close animation (#196).

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

for (const { name, flags } of [
  { name: "", flags: [] },
  { name: " with slow clients", flags: ["--slow-commit", "250"] },
]) {
  test(`stack bar: survives closing the shown member${name}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [w1, w2, w3] = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(w3.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "k");
      await s.waitFor(
        () => s.stackThumbnails(),
        (tabs) => tabs.length === 2,
        { what: "two stacked windows" },
      );
      await s.settled();
      await s.focus(w1.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "l");
      await s.waitFor(
        () => s.stackThumbnails(),
        (tabs) => tabs.length === 3 && tabs.every((tab) => tab.visible),
        { what: "three visible stack tabs" },
      );
      await s.settled();
      assert.equal(await s.focusedId(), w1.id, "the shown member has focus");

      const remaining = await closeAndSettle(s, w1.id);
      assert.equal(remaining.length, 2, "two windows left");
      const focused = await s.focusedId();
      assert.ok(
        remaining.some((w) => w.id === focused && w.actor?.visible),
        "another member is shown",
      );
      const tabs = await s.stackThumbnails();
      assert.deepEqual(tabs.map((tab) => tab.id).sort(), [w2.id, w3.id].sort(), "two remaining tabs");
      assert.ok(
        tabs.every((tab) => tab.visible),
        "the stack bar is visible after the close animation",
      );
    });
  });
}
