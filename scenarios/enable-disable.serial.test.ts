// SPDX-License-Identifier: GPL-3.0-or-later

// Disabling the extension with windows open leaves them where they are and
// as they are (no actor left mid-animation, no snapshot clone behind), and
// enabling it again adopts and tiles them.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkInvariants } from "./lib/invariants.js";
import { UUID, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace } from "./lib/trace.js";

test("enable/disable: windows survive a disable and are re-tiled on enable", async (t) => {
  await withSession(t, {}, async (s) => {
    const tiled = await openInTurn(s, 3);

    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
      (st) => st !== 1,
      {
        what: "the extension disabled",
      },
    );
    // settled() also requires every actor at rest and no clone left over.
    const off = await s.settled();
    for (const w of tiled)
      assert.deepEqual(off.find((x) => x.id === w.id)!.frame, w.frame, `${w.title} left alone`);

    // Move one by hand while disabled, so enabling has something to fix.
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${tiled[0].id}).move_resize_frame(true, 300, 300, 640, 400); 0`);
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.find((w) => w.id === tiled[0].id)!.frame.x === 300,
      {
        what: "the window moved by hand",
      },
    );

    await s.eval(`Main.extensionManager.enableExtension("${UUID}")`);
    await s.waitFor(
      () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
      (st) => st === 1,
      {
        what: "the extension enabled",
      },
    );
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 3,
      { what: "all three adopted" },
    );
    assert.deepEqual(await checkInvariants(s), [], "tiled again");
  });
});

// The spawn hold is for windows arriving at their first frame. Holding windows
// already open when the extension is enabled makes each blink out for two
// paints and fade back in (op=0, then 79 -> 255 over 100ms) instead of moving
// straight to its tile.
test("enable/disable: windows already open at enable are never hidden", async (t) => {
  await withSession(t, {}, async (s) => {
    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(
      () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
      (st) => st !== 1,
      {
        what: "the extension disabled",
      },
    );
    s.spawn("2", "100", "1");
    const ws = await s.waitForWindows(2);
    // Untiled, at their own size: what enabling has to resize.
    await s.waitFor(
      () =>
        s.eval<number>(
          "global.get_window_actors().filter(a => a.opacity === 255 && !a.get_transition('opacity')).length",
        ),
      (n) => n === 2,
      { what: "both windows fully shown" },
    );

    await s.traceStart();
    await s.eval(`Main.extensionManager.enableExtension("${UUID}")`);
    await s.waitFor(
      () => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`),
      (st) => st === 1,
      {
        what: "the extension enabled",
      },
    );
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.length === 2,
      { what: "both adopted" },
    );
    await s.settled();
    const lines = await s.traceStop();
    const ids = new Set(ws.map((w) => w.id));
    const hidden = parseTrace(lines)
      .filter((e) => e.layer === "actor" && ids.has(e.id) && e.opacity < 255)
      .map((e) => `${e.ms}ms #${e.paint}: w${e.id} op=${e.opacity}`);
    assert.deepEqual(hidden, [], "an adopted window was hidden");
  });
});
