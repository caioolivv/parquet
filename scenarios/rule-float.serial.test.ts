// SPDX-License-Identifier: GPL-3.0-or-later

// A window a new float rule matches leaves the layout as if it had been
// floated by hand (#180): centered at its own size, animated on the way, and
// on top, though it may not have the focus. Removing the rule tiles it again.
// Serial: the way there must draw intermediate sizes.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assertCommittedInTime, centered, NATURAL, rect } from "./lib/assert.js";
import { toggle, waitForCentered, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { floatBy, setRules } from "./lib/rule-float.js";
import { type Session, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { assertAnimated, widthsDrawn } from "./lib/trace.js";

const SPEEDS = [
  { client: "a window", flags: [] },
  { client: "a slow client's window", flags: ["--slow-commit", "50"] },
];

const topmost = (s: Session): Promise<number> =>
  s.eval(`Number(global.display.sort_windows_by_stacking(
    global.get_window_actors().map(a => a.meta_window)).at(-1).get_id())`);

for (const { client, flags } of SPEEDS) {
  test(`float rule: ${client} floated from its tile as by hand`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      const [other, w] = (await openInTurn(s, 2, flags)).sort((a, b) => a.title.localeCompare(b.title));
      await s.focus(other.title);
      await s.settled();
      const [{ workArea }] = await s.monitors();
      const target = centered(NATURAL, workArea);

      const mark = s.logMark();
      await s.traceStart();
      await floatBy(s, w);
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
      assert.deepEqual(await checkInvariants(s), []);

      await setRules(s);
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.tiles.length === 2,
        { what: "it to tile again" },
      );
      assert.deepEqual(await checkInvariants(s), [], "tiled again");
      assertCommittedInTime(s.logSince(mark));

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

  test(`float rule: ${client} floated from a thumbnail goes over the centered one`, async (t) => {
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

      const mark = s.logMark();
      await s.traceStart();
      await floatBy(s, ws[1]);
      const widths = widthsDrawn(await s.traceStop(), ws[1].id);

      const now = await s.window(ws[1].title);
      assert.equal(rect(now.frame), rect(target), "centered at its own size");
      assert.ok(now.actor?.visible, "shown");
      assertAnimated(widths, thumb, target);
      assert.equal(await topmost(s), ws[1].id, "above the centered window");
      await waitForMode(s, true);
      assert.deepEqual(await checkInvariants(s), []);
      assertCommittedInTime(s.logSince(mark));
    });
  });
}
