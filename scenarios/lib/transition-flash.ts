// SPDX-License-Identifier: GPL-3.0-or-later

// Drives the chords of the transition-flash files, parallel and serial.

import assert from "node:assert/strict";

import { rect } from "./assert.js";
import { checkInvariants } from "./invariants.js";
import type { Session } from "./session.js";
import { movesAwayFromTarget, parseTrace } from "./trace.js";

export type Case = {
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

export const SWAPS = Array.from({ length: 4 }, (_, i) => ["Super_L", "Shift_L", i % 2 ? "h" : "l"]);
export const FLIPS = Array.from({ length: 4 }, () => ["Super_L", "e"]);

// While every window waits behind a still snapshot nothing repaints, and a
// target that comes and goes meanwhile is in no paint: each paint asks for the
// next.
const REPAINT = `globalThis.__parquetRepaintId =
    global.stage.connect("after-paint", () => global.stage.queue_redraw());
  global.stage.queue_redraw(); 0`;
const STOP_REPAINT = "global.stage.disconnect(__parquetRepaintId); 0";

// Two windows side by side, driven by `chords`; returns the paints where a
// window moved away from its target, and then anything wrong with where the
// windows came to rest (a superseded target that landed after all, say).
export async function traceChords(s: Session, c: Case): Promise<string[]> {
  s.spawn(
    "2",
    "100",
    "1",
    ...(c.minWidth ? ["--min-width", String(c.minWidth)] : []),
    ...(c.slowCommit ? ["--slow-commit", String(c.slowCommit)] : []),
  );
  await s.waitForWindows(2);
  // At rest only once a client this slow has had time to answer twice over: 70ms
  // is what settled() counts a poll for, and 3 its default.
  const rest = { timeoutMs: 20000, stablePolls: Math.max(3, Math.ceil((2 * (c.slowCommit ?? 0)) / 70)) };
  const [left] = (await s.settled(rest)).sort((a, b) => a.frame.x - b.frame.x);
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
      width = (await s.settled(rest)).find((w) => w.id === left.id)!.frame.width;
    }
    assert.ok(width > 1200, "the left window grown to 70%");
  }
  const initial = (await s.window(left.title)).frame;
  await s.eval(REPAINT);
  await s.traceStart();
  await s.keySequence(c.chords, c.gapMs);
  await s.settled(rest);
  const lines = await s.traceStop();
  await s.eval(STOP_REPAINT);
  const jumps = movesAwayFromTarget(lines);
  const entries = parseTrace(lines).filter((e) => e.id === left.id && e.layer === "actor" && e.target);
  const changes = entries.filter((e, i) => i > 0 && rect(e.target!) !== rect(entries[i - 1].target!));
  assert.ok(changes.length >= c.chords.length - 1, "the requested layout changes were painted");
  assert.equal(
    rect(entries.at(-1)!.target!),
    rect(initial),
    "the last chord returned the window to its original tile",
  );
  if (c.gapMs < 600) {
    const interrupted = changes.some((e) => {
      const i = entries.indexOf(e);
      const prior = entries[i - 1];
      return c.slowCommit
        ? rect(prior.frame) !== rect(prior.target!)
        : rect(prior.at!) !== rect(prior.target!);
    });
    assert.ok(interrupted, "a subsequent layout arrived while the previous target was still in flight");
  } else {
    assert.ok(
      entries.some((e) => e.opacity > 0 && rect(e.at!) !== rect(e.frame)),
      "the motion was painted",
    );
  }
  return [...(c.restOnly ? [] : jumps), ...(await checkInvariants(s))];
}
