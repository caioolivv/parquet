// SPDX-License-Identifier: GPL-3.0-or-later

// A close hands the focus border to the next window without a missing paint
// (#218), even when the successor was hidden in a stack or a thumbnail.

import assert from "node:assert/strict";
import { test } from "node:test";

import { CLOSE_PROBE, CLOSE_STOP, type CloseSample } from "./lib/focus-border-motion.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

// A close must hand off the ring without a missing first paint (#218).
for (const mode of ["tiled", "stacked", "two-member stack", "floating", "focus mode"]) {
  for (const flags of [[], ["--slow-commit", "250"]]) {
    test(`focus border: close handoff in ${mode}${flags.length ? " with slow clients" : ""}`, async (t) => {
      await withSession(t, {}, async (s) => {
        await s.setAnimations(true);
        const count = mode === "two-member stack" ? 2 : 3;
        const [w1, w2, w3] = (await openInTurn(s, count, flags)).sort((a, b) =>
          a.title.localeCompare(b.title),
        );
        let closing = count === 2 ? w2 : w3;
        await s.focus(closing.title);
        if (mode === "two-member stack") {
          await s.keys("Super_L", "Shift_L", "Alt_L", "h");
          await s.waitFor(
            () => s.stackThumbnails(),
            (tabs) => tabs.length === 2 && tabs.every((tab) => tab.visible),
            { what: "two visible stack tabs" },
          );
        } else if (mode === "stacked") {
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
          closing = w1;
        } else if (mode === "floating") {
          await s.keys("Super_L", "BackSpace");
          await s.waitFor(
            () => s.snapshot(),
            (snap) => snap.floating.some((f) => f.id === closing.id),
            { what: "the focused window floated" },
          );
        } else if (mode === "focus mode") {
          await toggle(s);
          await waitForMode(s, true);
        }
        const stacked = await s.settled();
        assert.equal(await s.focusedId(), closing.id);

        const before = (await s.snapshot()).focusBorder;
        assert.equal(before?.windowId, closing.id, "border before closing");
        assert.ok(before?.mapped, "border shown before closing");

        await s.eval(CLOSE_PROBE);
        const remaining = await closeAndSettle(s, closing.id);
        const samples = await s.eval<CloseSample[]>(CLOSE_STOP);
        assert.equal(remaining.length, count - 1);
        const focused = remaining.find((w) => w.id === (samples.at(-1)?.focus ?? null));
        assert.ok(
          focused?.actor?.visible && focused.id === (await s.focusedId()),
          "successor shown and focused",
        );
        if (mode === "two-member stack") {
          const previous = stacked.find((w) => w.id === focused.id)!;
          assert.equal(previous.actor?.visible, false, "successor was hidden in the stack");
          assert.ok(focused.frame.height > previous.frame.height, "survivor grew into the tab bar's space");
        }
        assert.ok(
          samples.some((p) => p.focus === focused.id && p.mapped && p.opacity === 255),
          "handoff sampled",
        );
        assert.deepEqual(
          samples.filter((p) => !p.mapped),
          [],
          "no unmapped border during the close",
        );
        // A promotion can hold the newly shown actor behind a snapshot
        // away from its frame. The ring waits with the actor (HOLD_PROBE).
        assert.deepEqual(
          samples.filter((p) => p.opacity === 0 && !(mode === "focus mode" && p.held)),
          [],
          "no missing border on a drawn window",
        );
        assert.deepEqual(
          samples.filter((p) => p.mapped && p.opacity > 0 && (p.error === null || p.error > 0.5)),
          [],
          "the ring stays on the focused window's frame",
        );
        const after = (await s.snapshot()).focusBorder;
        assert.equal(after?.windowId, focused.id, "border on successor after close animation");
        assert.ok(after?.mapped);
        const { x, y, width, height } = focused.frame;
        assert.deepEqual(after.rect, { x: x - 3, y: y - 3, width: width + 6, height: height + 6 });
      });
    });
  }
}
