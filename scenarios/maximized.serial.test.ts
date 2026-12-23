// SPDX-License-Identifier: GPL-3.0-or-later

// Between unmaximize() and placement, the extension waits for the client's
// commit. Each settle must land at the commit, before its cap. A guard only.
// Serial: under load a commit can take longer than the cap.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFramesMatchTiles, assertNoOverlap } from "./lib/assert.js";
import { withSession } from "./lib/session.js";

const CAP = /deferred resize for .* (landed \(cap|did not land by the cap)/;

test("maximized: windows spawned maximized are placed at their client's commit", async (t) => {
  await withSession(t, {}, async (s) => {
    const mark = s.logMark();
    // Four rounds of three windows, each maximized at its first frame; each
    // round open for 1.5s. The last round stays.
    s.spawn("3", "100", "4", "1500", "--maximized");
    await s.waitForWindows(3, "test-window r4 ", { timeoutMs: 30000 });
    const ws = await s.settled();
    const snap = await s.snapshotOrNull();
    if (snap) assertFramesMatchTiles(snap, ws);
    assertNoOverlap(ws.filter((w) => !w.maximized));
    assert.deepEqual(
      s.logSince(mark).filter((l) => CAP.test(l)),
      [],
      "settles that reached the cap",
    );
  });
});
