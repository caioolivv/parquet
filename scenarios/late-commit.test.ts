// SPDX-License-Identifier: GPL-3.0-or-later

// A new window whose client redraws late. In power-saver Firefox takes about
// 270ms to draw a new window at its tile; the window must not be shown at the
// size it chose itself when the spawn hold's cap runs out. It fails if the cap
// does not outlast that (a 200ms cap showed it at its own size).
// Use a distinct app: a learned size can presize the window and bypass the hold.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Rect, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

const rect = (r: Rect): string => `${r.width}x${r.height}+${r.x}+${r.y}`;

test("late commit: a new window slow to redraw is not shown at its own size", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("1", "0", "1");
    await s.waitForWindows(1);
    const [first] = await s.settled();
    await s.traceStart();
    // A distinct app has no learned size and must go through the spawn hold.
    s.spawn("1", "0", "1", "--slow-commit", "300", "--app-id", "org.parquet.LateCommit");
    const ws = await s.waitForWindows(2);
    await s.settled();
    const entries = parseTrace(await s.traceStop());
    const added = ws.find((w) => w.id !== first.id)!;
    const mine = entries.filter((e) => e.id === added.id && e.layer === "actor");
    const rest = mine[mine.length - 1];
    assert.ok(rest, `no trace lines for ${added.title}`);
    const early = mine
      .filter((e) => e.opacity > 0 && Math.abs(e.frame.width - rest.frame.width) > 2)
      .map((e) => `${e.ms}ms: ${rect(e.frame)} op=${e.opacity}`);
    assert.deepEqual(early, [], `${added.title} shown before it reached ${rect(rest.frame)}`);
    assert.ok(
      mine.some((e) => e.opacity === 0 && Math.abs(e.frame.width - rest.frame.width) > 2),
      "the differently sized window was held",
    );
  });
});
