// SPDX-License-Identifier: GPL-3.0-or-later

// Serial: it reads the opacity of every paint from the moment of enabling, and
// under load the shell's own map fade starts after the setup took the windows
// for shown.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { UUID, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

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
    const adopted = await s.settled();
    const lines = await s.traceStop();
    const ids = new Set(ws.map((w) => w.id));
    const entries = parseTrace(lines);
    for (const id of ids)
      assert.ok(
        entries.some(
          (e) =>
            e.id === id &&
            e.layer === "actor" &&
            rect(e.frame) === rect(adopted.find((w) => w.id === id)!.frame) &&
            rect(e.frame) !== rect(ws.find((w) => w.id === id)!.frame),
        ),
        `adopted window ${id} painted`,
      );
    const hidden = entries
      .filter((e) => e.layer === "actor" && ids.has(e.id) && e.opacity < 255)
      .map((e) => `${e.ms}ms #${e.paint}: w${e.id} op=${e.opacity}`);
    assert.deepEqual(hidden, [], "an adopted window was hidden");
  });
});
