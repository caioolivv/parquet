// SPDX-License-Identifier: GPL-3.0-or-later

// PR-66: animation at the display's refresh rate, on a 144Hz monitor.
//
// - The drag tick runs once per displayed frame. It ran on a 16ms timeout
//   (62.5Hz): in a drag-resize the neighbour followed the dragged window's new
//   size up to two paints later, and a drop preview redrew a fraction of the
//   zones the pointer crossed.
// - A cascade and a crossfade draw a new state on most frames. This half
//   guards a property that already held, since both use `actor.ease`: it
//   passes on the parent. The two drag tests fail there.
//
// The pointer is moved from inside the shell, several times per 16ms, and what
// is drawn is read from the per-paint trace. A resize as fast as this must
// also not be reported as a relayout storm, which the harness fails on.

import assert from "node:assert/strict";
import { test } from "node:test";

import { putOnRight } from "./lib/steps.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";
import { withSession, type Session, type WindowState } from "./lib/session.js";

const OPTS = { flags: ["size=1920x1080@144"] };

async function twoWindows(s: Session): Promise<[WindowState, WindowState]> {
  s.spawn("2", "100", "1");
  await s.waitForWindows(2);
  return putOnRight(s, "test-window r1 w2");
}

// The entries of one layer where `key` differs from the entry before it.
function changes(entries: TraceEntry[], key: (e: TraceEntry) => string): TraceEntry[] {
  return entries.filter((e, i) => i > 0 && key(e) !== key(entries[i - 1]));
}

test("frame pacing: a drag-resize moves the neighbour on the same frame", async (t) => {
  await withSession(t, OPTS, async (s) => {
    const [left, right] = await twoWindows(s);
    const x = left.frame.x + left.frame.width - 1;
    const y = left.frame.y + Math.floor(left.frame.height / 2);
    await s.traceStart();
    await s.drag(left.id, [x, y], [x - 300, y], { op: "RESIZING_E", steps: 150, stepMs: 4 });
    await s.settled();
    const all = parseTrace(await s.traceStop());
    const actor = (id: number): TraceEntry[] => all.filter((e) => e.id === id && e.layer === "actor");
    const sizes = changes(actor(left.id), (e) => `${e.frame.width}`);
    const moves = changes(actor(right.id), (e) => `${e.target?.x}`);
    assert.ok(sizes.length >= 20, `the drag resized the window only ${sizes.length} times`);
    const onTime = sizes.filter((f) => moves.some((m) => m.monitorPaint === f.monitorPaint)).length;
    assert.ok(
      onTime >= 0.8 * sizes.length,
      `the neighbour followed on the same frame ${onTime} times out of ${sizes.length}`,
    );
  });
});

test("frame pacing: the drop preview follows the pointer at the display's rate", async (t) => {
  await withSession(t, OPTS, async (s) => {
    const [left, right] = await twoWindows(s);
    const from: [number, number] = [left.frame.x + 200, left.frame.y + 10];
    const y = right.frame.y + Math.floor(right.frame.height / 2);
    // Alternating between the right tile's left and right edge zones, each for
    // 10ms: longer than a frame, shorter than the old tick.
    const zones: Array<[number, number]> = [[right.frame.x + 20, y], [right.frame.x + right.frame.width - 20, y]];
    const path = Array.from({ length: 100 }, (_, i) => zones[i % 2]);
    await s.traceStart();
    await s.drag(left.id, from, from, { path, stepMs: 10 });
    await s.settled();
    const preview = parseTrace(await s.traceStop()).filter((e) => e.layer === "preview");
    const drawn = changes(preview, (e) => `${e.drawn.x}`).length;
    assert.ok(drawn >= 70, `the preview changed zone ${drawn} times out of 99`);
  });
});

test("frame pacing: a cascade and a crossfade draw a new state on most frames", async (t) => {
  await withSession(t, OPTS, async (s) => {
    const [left] = await twoWindows(s);
    await s.focus(left.title);
    const chords = { cascade: ["Super_L", "Shift_L", "l"], crossfade: ["Super_L", "Control_L", "l"] };
    for (const [what, chord] of Object.entries(chords)) {
      await s.traceStart();
      await s.keys(...chord);
      await s.settled({ stablePolls: 8 });
      const actor = parseTrace(await s.traceStop()).filter((e) => e.id === left.id && e.layer === "actor");
      const drawn = changes(actor, (e) => `${e.drawn.x},${e.drawn.width},${e.opacity}`);
      assert.ok(drawn.length >= 15, `${what}: only ${drawn.length} drawn states`);
      // From the second change on: the first may be the clone taking over,
      // ahead of the client's commit.
      const span = drawn[drawn.length - 1].monitorPaint! - drawn[1].monitorPaint! + 1;
      assert.ok(drawn.length - 1 >= 0.8 * span, `${what}: ${drawn.length - 1} drawn states in ${span} frames`);
    }
  });
});
