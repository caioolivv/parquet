// SPDX-License-Identifier: GPL-3.0-or-later

// A window released by a never-tile rule leaves the layout as if it had been
// floated by hand (#180): centered at its own size, animated on the way, and
// on top, though it may not have the focus. Serial: release must draw intermediate sizes.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centered, NATURAL, rect } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { assertRestInvariant, release, setRules } from "./lib/never-tile-float.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { assertAnimated, widthsDrawn } from "./lib/trace.js";

const SPEEDS = [
  { client: "a window", flags: [] },
  { client: "a slow client's window", flags: ["--slow-commit", "90"] },
];

const topmost = (s: Session): Promise<number> =>
  s.eval(`Number(global.display.sort_windows_by_stacking(
    global.get_window_actors().map(a => a.meta_window)).at(-1).get_id())`);

for (const { client, flags } of SPEEDS) {
  test(`never tile: ${client} released from its tile floats as by hand`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(other.title);
      await s.settled();
      const [{ workArea }] = await s.monitors();
      const target = centered(NATURAL, workArea);

      await s.traceStart();
      await release(s, w);
      const widths = widthsDrawn(await s.traceStop(), w.id);

      assert.equal(rect((await s.window(w.title)).frame), rect(target), "centered at its own size");
      assertAnimated(widths, w.frame, target);
      assert.equal(await topmost(s), w.id, "raised, though another window has the focus");
      assert.equal(await s.focusedId(), other.id, "the focus stays");
      assert.equal(
        (await s.window(other.title)).frame.width,
        workArea.width - 16,
        "the tile takes the monitor",
      );
      await assertRestInvariant(s, w);

      await setRules(s);
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.tiles.length === 2,
        { what: "it to tile again" },
      );
      assert.deepEqual(await checkInvariants(s), [], "tiled again");

      await s.focus(w.title);
      await s.keys("Super_L", "BackSpace");
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.floating.some((f) => f.id === w.id),
        { what: "it floated by hand" },
      );
      await s.settled();
      assert.equal(rect((await s.window(w.title)).frame), rect(target), "its own size is still known");
    });
  });

  test(`never tile: ${client} released from a thumbnail floats over the centered one`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const ws = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(ws[0].title);
      await toggle(s);
      await waitForMode(s, true);
      await waitForCentered(s, ws[0].id);
      await s.settled();
      const thumb = (await s.thumbnails()).find((th) => th.id === ws[1].id)!.rect;
      const [{ workArea }] = await s.monitors();
      const target = centered(NATURAL, workArea);

      await s.traceStart();
      await release(s, ws[1]);
      const widths = widthsDrawn(await s.traceStop(), ws[1].id);

      const now = await s.window(ws[1].title);
      assert.equal(rect(now.frame), rect(target), "centered at its own size");
      assert.ok(now.actor?.visible, "shown");
      assertAnimated(widths, thumb, target);
      assert.equal(await topmost(s), ws[1].id, "above the centered window");
      await waitForMode(s, true);
      await assertRestInvariant(s, ws[1]);
    });
  });
}
