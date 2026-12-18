// SPDX-License-Identifier: GPL-3.0-or-later

// PR-79 (issue #108): a keyboard move flashed. Two tiles a few pixels apart in
// size (odd gaps, a 1px rounding, a fractional scale) are still a resize to
// Mutter, which moves the frame, and the actor with it, only when the client
// commits, yet the move took the cascade's path as a "pure move" (the size
// change is under TRANSITION_MIN_DELTA_PX). The cascade's translation was set
// at once and added to the old position, so for the whole wait each window
// was drawn a tile past its target: the right-hand one off the screen to the
// right, the left-hand one off to the left, and their quadrants empty.
//
// The trace's first line already has it, so "moves away from its target"
// (PR-48's check) cannot see it: what is checked is that a window is never
// drawn outside the span between its old tile and its new one. The client
// commits 70ms late, so the fault lasts several paints instead of racing a
// commit of 8-35ms. The control, equal tiles that Mutter moves at once, passes
// before the fix as well.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";
import { checkInvariants } from "./lib/invariants.js";
import { drawnOffItsWay, leaps, movesAwayFromTarget } from "./lib/trace.js";

const RIGHT = ["Super_L", "Alt_L", "l"];
const LEFT = ["Super_L", "Alt_L", "h"];

type Case = {
  // Odd gaps make the two tiles differ by a pixel.
  unequal: boolean;
  chords: string[][];
  gapMs: number;
};

async function trace(s: Session, c: Case): Promise<string[]> {
  s.spawn("2", "100", "1", "--slow-commit", "70");
  await s.waitForWindows(2);
  if (c.unequal) {
    await s.setSetting("gap-inner", "i", 5);
    await s.setSetting("gap-outer", "i", 7);
  }
  const ws = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  const delta = Math.abs(ws[0].frame.width - ws[1].frame.width);
  if (c.unequal) assert.ok(delta >= 1 && delta < 8, `tiles should differ by 1-7px, not ${delta}`);
  else assert.equal(delta, 0, "tiles should be equal");
  await s.focus(ws[0].title);
  await s.traceStart();
  await s.keySequence(c.chords, c.gapMs);
  await s.settled({ timeoutMs: 20000 });
  const lines = await s.traceStop();
  return [...drawnOffItsWay(lines), ...leaps(lines), ...movesAwayFromTarget(lines), ...await checkInvariants(s)];
}

const cases: Array<[string, Case]> = [
  ["a move between tiles a pixel apart", { unequal: true, chords: [RIGHT], gapMs: 100 }],
  // The second lands while the first still waits for its commit: the window
  // is held where it is drawn, and turns back from there.
  ["a move back before the first one's commit", { unequal: true, chords: [RIGHT, LEFT], gapMs: 60 }],
  ["moves that do not overlap", { unequal: true, chords: [RIGHT, LEFT, RIGHT], gapMs: 600 }],
  ["control: a move between equal tiles", { unequal: false, chords: [RIGHT, LEFT], gapMs: 600 }],
];
for (const [label, c] of cases) {
  test(`PR-79: ${label} is never drawn off its way`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await trace(s, c), []);
    });
  });
}
