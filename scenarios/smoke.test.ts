// SPDX-License-Identifier: GPL-3.0-or-later

// Smoke test: the extension loads, tiles three windows, lets them go when
// they close, and disables cleanly, without a warning or error of its own.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertFramesMatchTiles, assertNoOverlap, leafCounts, shapeOf, short, treeOn } from "./lib/assert.js";
import { UUID, withSession } from "./lib/session.js";

test("smoke: enable, spawn three, close, disable", async (t) => {
  await withSession(t, {}, async (s) => {
    // `start` returns once the extension is active.
    assert.equal(await s.eval(`Main.extensionManager.lookup("${UUID}").state`), 1);

    const client = s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    const ws = await s.settled();
    const snap = await s.snapshot();
    // Which split the third window lands in depends on focus at its arrival,
    // so only the leaf count is fixed: one leaf per window, all on monitor 0.
    assert.deepEqual([...leafCounts(snap).values()], [1, 1, 1], shapeOf(treeOn(snap, 0), short));
    assertFramesMatchTiles(snap, ws);
    assertNoOverlap(ws);

    await client.close();
    await s.waitForWindows(0);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 0,
      { what: "the model to empty" },
    );

    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
      (st) => st !== 1,
      { what: "the extension to be disabled" },
    );
    assert.equal(await s.eval(`Main.extensionManager.lookup("${UUID}").error ?? ""`), "");
  });
});
