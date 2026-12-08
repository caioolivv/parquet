// PR-48: a relayout that supersedes a transition still in flight (a second
// side swap before the first has finished) makes the window jump. The old
// transition is cancelled, which resets the actor to its logical frame, and
// the new one starts from there: in one frame the window leaps from where it
// was drawn mid-flight back to its old position, then eases toward the new
// one. In the trace that is a window moving *away* from its frame from one
// paint to the next (e.g. 717 -> 956px), which an ease never does.
//
// Known failure, tracked by PR-48: on main it happens on every superseding
// swap, for both windows. The control case, swaps far enough apart that no
// transition is superseded, must stay clean, and keeps the rule honest.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";
import { movesAwayFromTarget, parseTrace } from "./lib/trace.js";

// Two windows side by side, swapped back and forth `swaps` times, `gapMs`
// apart; returns the paints where a window moved away from its frame.
async function swapAndTrace(s: Session, swaps: number, gapMs: number, minWidth?: number): Promise<string[]> {
  s.spawn("2", "100", "1", ...(minWidth ? ["--min-width", String(minWidth)] : []));
  await s.waitForWindows(2);
  const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(left.title);
  const chords = Array.from({ length: swaps }, (_, i) => ["Super_L", "Shift_L", i % 2 ? "h" : "l"]);
  await s.traceStart();
  await s.keySequence(chords, gapMs);
  await s.settled({ timeoutMs: 20000 });
  return movesAwayFromTarget(parseTrace(await s.traceStop()));
}

test("PR-48 control: swaps that do not overlap never jump", async (t) => {
  await withSession(t, {}, async (s) => {
    assert.deepEqual(await swapAndTrace(s, 4, 600), [], "windows drawn moving away from their frames");
  });
});

for (const [label, minWidth] of [
  ["", undefined],
  [" with a window near its minimum width", 900],
] as const) {
  test(
    `PR-48: a swap landing mid-transition never jumps${label}`,
    { todo: "known failure, tracked by PR-48" },
    async (t) => {
      await withSession(t, {}, async (s) => {
        // 120ms apart: each swap lands halfway through the previous 250ms one.
        assert.deepEqual(await swapAndTrace(s, 4, 120, minWidth), [], "windows drawn moving away from their frames");
      });
    },
  );
}
