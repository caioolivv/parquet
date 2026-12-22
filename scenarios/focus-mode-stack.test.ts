// SPDX-License-Identifier: GPL-3.0-or-later

// Focus mode and stacks (#198): every window of a stack is a thumbnail, the
// ones behind the shown one too. Focusing one centers it and makes it the one
// its stack shows, and leaving the mode puts the stack back as that.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shapeOf, short, treeOn } from "./lib/assert.js";
import { assertFocusMode, toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

async function waitForShape(s: Session, shape: string): Promise<void> {
  await s.waitFor(
    async () => shapeOf(treeOn(await s.snapshot(), 0), short),
    (now) => now === shape,
    { what: `the tree to be ${shape}` },
  );
}

test("focus mode: a window behind the front one of a stack is a thumbnail, and focusing it makes it the stack's front", async (t) => {
  await withSession(t, {}, async (s) => {
    const ws = (await openInTurn(s, 2)).sort((a, b) => a.title.localeCompare(b.title));
    const [w1, w2] = ws;
    await s.focus(w1.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "l");
    await waitForShape(s, "S(w2, *w1)");
    const stacked = await s.settled();

    await toggle(s);
    await waitForMode(s, true);
    const entered = await assertFocusMode(s, w1.id);
    assert.deepEqual(
      entered.find((w) => w.id === w2.id)!.frame,
      stacked.find((w) => w.id === w2.id)!.frame,
      "the hidden stack member keeps its frame",
    );
    assert.deepEqual(
      (await s.thumbnails()).map((x) => x.id),
      [w2.id],
      "the hidden member of the stack is a thumbnail",
    );

    await s.focus(w2.title);
    await waitForCentered(s, w2.id);
    await assertFocusMode(s, w2.id);
    await waitForShape(s, "S(*w2, w1)");

    await toggle(s);
    await waitForMode(s, false);
    const after = await s.settled();
    const front = after.find((x) => x.id === w2.id)!;
    const behind = after.find((x) => x.id === w1.id)!;
    assert.ok(front.actor?.visible, "the centered window is the stack's shown one");
    assert.equal(behind.actor?.visible, false, "the other member is hidden again");
    assert.deepEqual(behind.frame, front.frame, "the stack's members share its frame");
    assert.deepEqual(await s.thumbnails(), [], "no thumbnail left");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
