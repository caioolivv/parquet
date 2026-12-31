// SPDX-License-Identifier: GPL-3.0-or-later

// A relayout that supersedes an animation in flight (a second side swap before
// the first finishes) must not make the window jump: move *away* from its
// target between paints. A window is drawn as its actor or the snapshot clone
// standing in for it (lib/trace.ts). Here are the controls, swaps far enough
// apart that nothing is superseded, which keep the rule honest, and where a
// slow client's windows come to rest. The superseding cases are serial.

import assert from "node:assert/strict";
import { test } from "node:test";

import { withSession } from "./lib/session.js";
import { type Case, SWAPS, traceChords } from "./lib/transition-flash.js";

const controls: Array<[string, Case]> = [
  ["swaps that do not overlap", { chords: SWAPS, gapMs: 600 }],
  ["size-changing swaps that do not overlap", { chords: SWAPS, gapMs: 600, unequal: true }],
];
for (const [label, c] of controls) {
  test(`transition control: ${label} never jump`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await traceChords(s, c), [], "windows drawn moving away from their frames");
    });
  });
}

// The client commits 150ms late, past the transition's 100ms commit wait, so a
// swap back 120ms later finds the window's frame still the one it is leaving.
// The layout asks for exactly that frame, and the request must still be sent
// (LayoutApplier.placeUnmoved), or the first swap's late commit leaves both
// windows on each other's tiles for good. Only the resting place is checked:
// on the way a client this slow pops at each late commit (see COMMIT_TIMEOUT_MS).
test("transitions: a swap straight back from a client slower than the commit wait leaves both windows on their tiles", async (t) => {
  await withSession(t, {}, async (s) => {
    const c: Case = { chords: SWAPS.slice(0, 2), gapMs: 120, unequal: true, slowCommit: 150, restOnly: true };
    assert.deepEqual(await traceChords(s, c), [], "windows not on their tiles");
  });
});

// The same from a client slower than the hold that follows the commit wait
// (WindowTransitions.leaveSuperseded): the window goes back to its frame, and
// the late commits still leave both windows on their tiles. It covers that way
// back, so it passes without the hold.
test("transitions: swaps of a client slower than the hold at the newest tile leave both windows on their tiles", async (t) => {
  await withSession(t, {}, async (s) => {
    const c: Case = { chords: SWAPS, gapMs: 60, unequal: true, slowCommit: 800, restOnly: true };
    assert.deepEqual(await traceChords(s, c), [], "windows not on their tiles");
  });
});
