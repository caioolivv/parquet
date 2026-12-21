// SPDX-License-Identifier: GPL-3.0-or-later

// A lock/unlock cycle keeps the layout: positions, sizes, split ratios,
// floats and kept-maximized windows (see docs/mutter.md, "Lock screen").
// Session.lock() switches the session mode, which is all the sandbox's
// logind-less shell lets the extension see. Fails with `unlock-dialog` removed
// from session-modes in the installed metadata.json.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { checkInvariants } from "./lib/invariants.js";
import { withSession } from "./lib/session.js";
import { openInTurn, resizeUntil } from "./lib/steps.js";

test("lock: the layout survives a lock/unlock cycle", async (t) => {
  await withSession(t, {}, async (s) => {
    const start = (await openInTurn(s, 3)).sort((a, b) => a.frame.x - b.frame.x);

    // Something only the user could have made: a skewed split and a float.
    await resizeUntil(s, start[0].title, ["Super_L", "Control_L", "l"], (w) => w.frame.width >= 1300);
    const floated = start[2];
    await s.focus(floated.title);
    await s.keys("Super_L", "BackSpace");
    await s.waitFor(
      () => s.snapshot(),
      (snap) => snap.floating.some((f) => f.id === floated.id),
      {
        what: `${floated.title} to float`,
      },
    );
    const before = await s.settled();
    const ratiosBefore = JSON.stringify((await s.snapshot()).trees);

    await s.lock();
    assert.equal(await s.extensionState(), 1, "the extension stays active while locked");
    await s.unlock();
    assert.equal(await s.extensionState(), 1, "and after");

    const after = await s.settled();
    for (const w of before) {
      const now = after.find((x) => x.id === w.id)!;
      assert.equal(rect(now.frame), rect(w.frame), `${w.title} kept its frame`);
    }
    const snap = await s.snapshot();
    assert.ok(
      snap.floating.some((f) => f.id === floated.id),
      `${floated.title} is still floating`,
    );
    assert.equal(JSON.stringify(snap.trees), ratiosBefore, "the trees and their ratios are unchanged");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
