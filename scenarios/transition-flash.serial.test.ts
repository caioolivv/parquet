// SPDX-License-Identifier: GPL-3.0-or-later

// PR-48: a relayout that supersedes an animation still in flight (a second
// side swap before the first has finished) made the window jump. The old
// animation was cut, which reset the actor, and the new one started from the
// window's logical frame: in one frame the window leapt from where it was
// drawn mid-flight back to its old position, then eased toward the new one.
// In the trace that is a window moving *away* from its target from one paint
// to the next (e.g. 717 -> 956px), which an ease never does. "Where the
// window is drawn" is its visible layer: the actor, or the snapshot clone
// standing in for it while a WindowTransition waits for the client
// (scenarios/lib/trace.ts).
//
// Two halves of equal width only move when swapped, so their swaps take the
// cascade. Unequal halves change size too, and so does a flip: those take a
// WindowTransition, which supersedes differently (a snapshot instead of a
// translation). A slow client gets a swap while the transition still waits
// for the previous commit. Each path has its case, and each failed before
// the fix, on every superseding swap, for both windows. The controls, swaps
// far enough apart that nothing is superseded, keep the rule honest.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";
import { checkInvariants } from "./lib/invariants.js";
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
    "2", "100", "1",
    ...(c.minWidth ? ["--min-width", String(c.minWidth)] : []),
    ...(c.slowCommit ? ["--slow-commit", String(c.slowCommit)] : []),
  );
  await s.waitForWindows(2);
  const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(left.title);
  if (c.unequal) {
    await s.setSetting("resize-step", "d", 0.2);
    await s.keys("Super_L", "Control_L", "l");
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.some((w) => w.frame.width > 1200),
      { what: "the left window grown to 70%" },
    );
    await s.settled();
  }
  await s.traceStart();
  await s.keySequence(c.chords, c.gapMs);
  await s.settled({ timeoutMs: 20000 });
  const jumps = movesAwayFromTarget(await s.traceStop());
  return [...(c.restOnly ? [] : jumps), ...await checkInvariants(s)];
}

const controls: Array<[string, Case]> = [
  ["swaps that do not overlap", { chords: SWAPS, gapMs: 600 }],
  ["size-changing swaps that do not overlap", { chords: SWAPS, gapMs: 600, unequal: true }],
];
for (const [label, c] of controls) {
  test(`PR-48 control: ${label} never jump`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await traceChords(s, c), [], "windows drawn moving away from their frames");
    });
  });
}

// 120ms apart: each lands halfway through the previous 250ms animation.
const cases: Array<[string, Case]> = [
  ["a swap landing mid-cascade", { chords: SWAPS, gapMs: 120 }],
  ["a swap landing mid-cascade, with a window near its minimum width", { chords: SWAPS, gapMs: 120, minWidth: 900 }],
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
  test(`PR-48: ${label} never jumps`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await traceChords(s, c), [], "windows drawn moving away from their frames");
    });
  });
}

// The client commits 150ms late, past the transition's 100ms commit wait, so
// the swap back, 120ms later, finds no transition pending and the window's
// frame still the one it is leaving: the layout asked for exactly that frame,
// so nothing was sent, and the first swap's late commit left both windows on
// each other's tiles for good. Only where they come to rest is checked. On
// the way there they do jump: once its transition has given up waiting, a
// client this slow pops at each late commit, which a longer wait would hide
// at the cost of a longer-frozen snapshot (see COMMIT_TIMEOUT_MS).
test("transitions: a swap straight back from a client slower than the commit wait leaves both windows on their tiles", async (t) => {
  await withSession(t, {}, async (s) => {
    const c: Case = { chords: SWAPS.slice(0, 2), gapMs: 120, unequal: true, slowCommit: 150, restOnly: true };
    assert.deepEqual(await traceChords(s, c), [], "windows not on their tiles");
  });
});
