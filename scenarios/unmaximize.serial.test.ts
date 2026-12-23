// SPDX-License-Identifier: GPL-3.0-or-later

// Un-maximizing a tiled window by hand (Super+Down, the title bar) must show
// one animation from full screen to its tile, never off its monitor, jumping
// or past the work area. The shell's own stretch heads for the restore frame,
// the tile only if the layout did not change (see docs/mutter.md, "Maximize
// and fullscreen"), so it is taken over; a drag keeps the shell's.
// Serial: the second maximize must land milliseconds after the un-maximize.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";
import {
  assertShellEffectsClear,
  autoMaximizeOff,
  byId,
  describe,
  maximizedBesideAnother,
} from "./lib/unmaximize.js";

// Maximized again before the client has committed the un-maximize (a client
// or script toggling it): the takeover's transition must not carry on over
// the re-maximized window, whose actor would stay scaled for the half tile
// (2.03) on the full-screen buffer: drawn up to 3630px wide. Asserted on the
// frame as drawn whatever its opacity, which varies from run to run.
test("un-maximize: a window maximized again mid un-maximize is never drawn past the work area", async (t) => {
  await withSession(t, {}, async (s) => {
    await autoMaximizeOff(s);
    const { win } = await maximizedBesideAnother(s);
    const [{ workArea }] = await s.monitors();
    const wideAll: string[] = [];
    for (const gapMs of (process.env.UNMAXIMIZE_GAPS ?? "2,5").split(",").map(Number)) {
      await s.traceStart();
      await s.eval(`const G = imports.gi.GLib;
        const w = global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${win.id});
        w.unmaximize();
        G.timeout_add(G.PRIORITY_DEFAULT, ${gapMs}, () => { w.maximize(); return G.SOURCE_REMOVE; });
        0`);
      await s.waitFor(
        () => byId(s, win.id),
        (w) => w.maximized,
        { what: "the window maximized again" },
      );
      await s.settled();
      const lines = await s.traceStop();
      const wide = parseTrace(lines)
        .filter((e) => e.id === win.id && e.layer !== "shell")
        .filter((e) => (e.at ?? e.drawn).width > workArea.width + 2)
        .map((e) => `${gapMs}ms gap: ${describe(e)}`);
      wideAll.push(
        ...wide.slice(0, 3),
        ...(wide.length > 3 ? [`${gapMs}ms gap: ... ${wide.length} paints in all`] : []),
      );
      const w = await byId(s, win.id);
      assert.equal(rect(w.frame), rect(workArea), "not maximized");
      await assertShellEffectsClear(s, win.id);
    }
    assert.deepEqual(wideAll, [], "drawn wider than the work area");
  });
});
