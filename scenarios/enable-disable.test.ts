// Disabling the extension with windows open leaves them where they are and
// as they are (no actor left mid-animation, no snapshot clone behind), and
// enabling it again adopts and tiles them.

import assert from "node:assert/strict";
import { test } from "node:test";

import { checkInvariants } from "./lib/invariants.js";
import { UUID, withSession } from "./lib/session.js";

test("enable/disable: windows survive a disable and are re-tiled on enable", async (t) => {
  // Re-enabling re-reads the log-level key, which the sandbox's
  // GNOME_TILING_LOG_LEVEL overrides; Settings warns about that.
  await withSession(t, { allowProblems: [/log-level setting .* ignored/] }, async (s) => {
    s.spawn("3", "100", "1");
    await s.waitForWindows(3);
    const tiled = await s.settled();

    await s.eval(`Main.extensionManager.disableExtension("${UUID}")`);
    await s.waitFor(() => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`), (st) => st !== 1, {
      what: "the extension disabled",
    });
    // settled() also requires every actor at rest and no clone left over.
    const off = await s.settled();
    for (const w of tiled) assert.deepEqual(off.find((x) => x.id === w.id)!.frame, w.frame, `${w.title} left alone`);

    // Move one by hand while disabled, so enabling has something to fix.
    await s.eval(`global.get_window_actors().map(a => a.meta_window)
      .find(w => Number(w.get_id()) === ${tiled[0].id}).move_resize_frame(true, 300, 300, 640, 400); 0`);
    await s.waitFor(() => s.windows(), (ws) => ws.find((w) => w.id === tiled[0].id)!.frame.x === 300, {
      what: "the window moved by hand",
    });

    await s.eval(`Main.extensionManager.enableExtension("${UUID}")`);
    await s.waitFor(() => s.eval<number>(`Main.extensionManager.lookup("${UUID}").state`), (st) => st === 1, {
      what: "the extension enabled",
    });
    await s.waitFor(() => s.snapshot(), (sn) => sn.tiles.length === 3, { what: "all three adopted" });
    assert.deepEqual(await checkInvariants(s), [], "tiled again");
  });
});
