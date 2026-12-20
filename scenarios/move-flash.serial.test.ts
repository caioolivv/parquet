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
import { drawnOffItsWay, leaps, movesAwayFromTarget, parseTrace } from "./lib/trace.js";

const RIGHT = ["Super_L", "Alt_L", "l"];
const LEFT = ["Super_L", "Alt_L", "h"];

type Case = {
  // Odd gaps make the two tiles differ by a pixel.
  unequal: boolean;
  chords: string[][];
  gapMs: number;
  // How much later than usual the client commits (default 70ms).
  slowCommit?: number;
};

// Two windows on tiles a pixel apart, the left one focused; returns the
// trace of `chords`.
async function traceChords(s: Session, c: Case): Promise<string[]> {
  s.spawn("2", "100", "1", "--slow-commit", String(c.slowCommit ?? 70));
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
  return s.traceStop();
}

async function trace(s: Session, c: Case): Promise<string[]> {
  const lines = await traceChords(s, c);
  return [...drawnOffItsWay(lines), ...leaps(lines), ...movesAwayFromTarget(lines), ...await checkInvariants(s)];
}

// Paints where a maximized window was drawn away from both its frame and the
// shell's stretch snapshot of it: whatever animates a maximize, the window is
// drawn where one of the two is.
function offFrameWhileMaximized(lines: string[], tol = 8): string[] {
  const shell = new Map<number, number>();
  const out: string[] = [];
  for (const e of parseTrace(lines)) {
    if (e.layer === "shell") shell.set(e.id, e.drawn.x);
    if (e.layer !== "actor" || e.opacity === 0 || e.frame.width < 1900) continue;
    const x = (e.at ?? e.drawn).x;
    const snapshot = shell.get(e.id);
    if (Math.abs(x - e.frame.x) > tol && (snapshot === undefined || Math.abs(x - snapshot) > tol)) {
      out.push(`${e.ms}ms #${e.paint} ${e.title} drawn at x=${x}, frame at ${e.frame.x}, snapshot at ${snapshot ?? "-"}`);
    }
  }
  return out;
}

const cases: Array<[string, Case]> = [
  ["a move between tiles a pixel apart", { unequal: true, chords: [RIGHT], gapMs: 100 }],
  // The second lands while the first still waits for its commit: the window
  // is held where it is drawn, and turns back from there.
  ["a move back before the first one's commit", { unequal: true, chords: [RIGHT, LEFT], gapMs: 60 }],
  ["moves that do not overlap", { unequal: true, chords: [RIGHT, LEFT, RIGHT], gapMs: 600 }],
  // Past the 200ms ease: the window stays drawn at its tile until the
  // commit, rather than easing back toward the old one and jumping. The
  // client's queued commits land 300-400ms after the move at 175ms, between
  // the old wait (the ease and 100ms) and the cap; 150ms lands inside the
  // old wait, 200ms past the cap. A narrow window: a failure here alone is
  // worth a rerun with SCENARIO_JOBS=1 before anything else.
  ["a move from a client slower than the ease", { unequal: true, chords: [RIGHT], gapMs: 100, slowCommit: 175 }],
  ["control: a move between equal tiles", { unequal: false, chords: [RIGHT, LEFT], gapMs: 600 }],
];
for (const [label, c] of cases) {
  test(`PR-79: ${label} is never drawn off its way`, async (t) => {
    await withSession(t, {}, async (s) => {
      assert.deepEqual(await trace(s, c), []);
    });
  });
}

// A maximize whose commit lands while the cascade is still easing: the
// shell's own maximize animation takes over, and the cascade, which a
// maximize never reaches through a relayout, must not keep drawing the
// window toward its old tile over the maximized frame.
test("move flash: a maximize during the cascade is drawn at its frame or the shell's snapshot", async (t) => {
  await withSession(t, {}, async (s) => {
    const lines = await traceChords(s, { unequal: true, chords: [RIGHT, ["Super_L", "Up"]], gapMs: 60 });
    assert.ok(
      parseTrace(lines).some((e) => e.layer === "actor" && e.frame.width >= 1900),
      "the window should have been maximized",
    );
    assert.deepEqual(offFrameWhileMaximized(lines), []);
  });
});
