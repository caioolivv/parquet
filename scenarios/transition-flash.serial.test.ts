// SPDX-License-Identifier: GPL-3.0-or-later

// A swap or a flip landing on an animation in flight must not make the window
// jump. Equal halves take the cascade, other moves a WindowTransition; each
// path has a case failing without the fix. Serial: under load a window was
// drawn moving away from its target, and a 60ms gap missed a whole target.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { type Case, FLIPS, SWAPS, traceChords } from "./lib/transition-flash.js";

// 120ms apart: each lands halfway through the previous 250ms animation.
const cases: Array<[string, Case]> = [
  ["a swap landing mid-cascade", { chords: SWAPS, gapMs: 120 }],
  [
    "a swap landing mid-cascade, with a window near its minimum width",
    { chords: SWAPS, gapMs: 120, minWidth: 900 },
  ],
  ["a size-changing swap landing mid-transition", { chords: SWAPS, gapMs: 120, unequal: true }],
  ["a flip landing mid-transition", { chords: FLIPS, gapMs: 120 }],
  // The client commits 70ms late, so each swap, 60ms after the last, lands
  // while the transition is still waiting for the previous commit, its
  // snapshot standing in for the hidden window.
  [
    "a size-changing swap landing before the last one's commit",
    { chords: SWAPS, gapMs: 60, unequal: true, slowCommit: 70 },
  ],
];
for (const [label, c] of cases) {
  test(`transition: ${label} never jumps`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await traceChords(s, c), [], "windows drawn moving away from their frames");
    });
  });
}
