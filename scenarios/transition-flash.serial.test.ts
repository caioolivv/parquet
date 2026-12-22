// SPDX-License-Identifier: GPL-3.0-or-later

// A relayout that supersedes an animation in flight (a second side swap before
// the first finishes) must not make the window jump: move *away* from its
// target between paints. A window is drawn as its actor or the snapshot clone
// standing in for it (lib/trace.ts). Equal halves take the cascade, other moves
// a WindowTransition; each path has a case failing without the fix, and the
// controls, swaps far enough apart that nothing is superseded, keep the rule
// honest.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkInvariants } from "./lib/invariants.js";
import { type Session, withSession } from "./lib/session.js";
import { movesAwayFromTarget } from "./lib/trace.js";

type Case = {
  // Chords pressed, `gapMs` apart, while tracing.
  chords: string[][];
  gapMs: number;
  minWidth?: number;
  // Make the halves unequal first (0.5 -> 0.7), so a swap changes sizes.
  unequal?: boolean;
  // The client takes this much longer to commit a new size.
  slowCommit?: number;
  // Check only where the windows come to rest, not how they got there.
  restOnly?: boolean;
};

const SWAPS = Array.from({ length: 4 }, (_, i) => ["Super_L", "Shift_L", i % 2 ? "h" : "l"]);
const FLIPS = Array.from({ length: 4 }, () => ["Super_L", "e"]);

// Two windows side by side, driven by `chords`; returns the paints where a
// window moved away from its target, and then anything wrong with where the
// windows came to rest (a superseded target that landed after all, say).
async function traceChords(s: Session, c: Case): Promise<string[]> {
  s.spawn(
    "2",
    "100",
    "1",
    ...(c.minWidth ? ["--min-width", String(c.minWidth)] : []),
    ...(c.slowCommit ? ["--slow-commit", String(c.slowCommit)] : []),
  );
  await s.waitForWindows(2);
  const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(left.title);
  if (c.unequal) {
    let width = left.frame.width;
    for (let i = 0; i < 4; i++) {
      await s.keys("Super_L", "Control_L", "l");
      await s.waitFor(
        () => s.windows(),
        (ws) => ws.some((w) => w.id === left.id && w.frame.width > width),
        { what: "the left window grown by one resize step" },
      );
      width = (await s.settled()).find((w) => w.id === left.id)!.frame.width;
    }
    assert.ok(width > 1200, "the left window grown to 70%");
  }
  await s.traceStart();
  await s.keySequence(c.chords, c.gapMs);
  await s.settled({ timeoutMs: 20000 });
  const jumps = movesAwayFromTarget(await s.traceStop());
  return [...(c.restOnly ? [] : jumps), ...(await checkInvariants(s))];
}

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
