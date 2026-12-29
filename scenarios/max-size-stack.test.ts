// SPDX-License-Identifier: GPL-3.0-or-later

// A window smaller than its tile, shown by a stack, is centered below the bar,
// which stays as wide as the tile and on it, whatever moves the window (#109).

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect, tileFor } from "./lib/assert.js";
import {
  assertBarGlides,
  assertCentered,
  bar,
  barOf,
  type BarPaint,
  byName,
  LIMITED,
  PROBE,
  SLOW,
  stackBesideAnother,
  STOP,
} from "./lib/max-size.js";
import { withSession } from "./lib/session.js";
import { closeAndSettle, openInTurn } from "./lib/steps.js";

for (const [client, slow] of [
  ["windows", []],
  ["slow windows", SLOW],
] as const) {
  test(`max size: a stack's bar stays on its tile as it switches between ${client} that fill it and not`, async (t) => {
    await withSession(t, {}, async (s) => {
      await openInTurn(s, 2, [...slow], LIMITED);
      await s.focus("test-window r1 w2 max500x400");
      await s.keys("Super_L", "Shift_L", "Alt_L", "h");
      await s.settled();
      if ((await s.stackThumbnails()).length !== 2) await s.keys("Super_L", "Shift_L", "Alt_L", "l");
      await s.waitFor(
        () => s.stackThumbnails(),
        (tabs) => tabs.length === 2,
        { what: "a stack" },
      );
      let ws = await s.settled();
      const room = await assertCentered(s, byName(ws, "w2"), "in the stack");
      const at = await bar(s);
      assert.deepEqual({ x: at.x, right: at.right }, barOf(room), "the bar is as wide as the tile");
      assert.ok(at.y < room.y, "above the room");

      await s.eval(PROBE);
      for (const shown of ["w1", "w2", "w1", "w2"]) {
        await s.keys("Super_L", "bracketright");
        await s.waitFor(
          () => s.windows(),
          (now) => byName(now, shown).actor!.visible,
          { what: `${shown} to be shown` },
        );
        ws = await s.settled();
      }
      const paints = await s.eval<BarPaint[]>(STOP);
      assert.ok(paints.length > 4, "the switches were painted");
      assertBarGlides(paints, at, at);
      await assertCentered(s, byName(ws, "w2"), "shown again");
    });
  });

  test(`max size: a stack's bar goes with its tile as ${client} that do not fill it move`, async (t) => {
    await withSession(t, {}, async (s) => {
      await stackBesideAnother(s, [...LIMITED, ...slow]);
      const w2 = "test-window r1 w2 max500x400";
      const steps: Array<[string, string[]]> = [
        ["a resize", ["Super_L", "Control_L", "l"]],
        ["a move", ["Super_L", "Shift_L", "l"]],
        ["a move back", ["Super_L", "Shift_L", "h"]],
      ];
      for (const [what, chord] of steps) {
        const from = await bar(s);
        const was = tileFor(await s.snapshot(), (await s.window(w2)).id)!;
        await s.eval(PROBE);
        await s.keys(...chord);
        await s.waitFor(
          () => s.snapshot(),
          (snap) => rect(tileFor(snap, was.id)!) !== rect(was),
          { what },
        );
        const ws = await s.settled();
        const paints = await s.eval<BarPaint[]>(STOP);
        const to = await bar(s);
        const room = await assertCentered(s, byName(ws, "w2"), what);
        assert.deepEqual({ x: to.x, right: to.right }, barOf(room), `${what}: the bar is on the tile`);
        assert.ok(paints.filter((p) => p.moving).length >= 3, `${what}: seen on the way`);
        assertBarGlides(paints, from, to);
      }

      // The neighbor closes: the tile grows to the whole screen.
      const from = await bar(s);
      await s.eval(PROBE);
      const ws = await closeAndSettle(s, byName(await s.windows(), "w3").id);
      const paints = await s.eval<BarPaint[]>(STOP);
      const room = await assertCentered(s, byName(ws, "w2"), "the neighbor closed");
      const to = await bar(s);
      assert.deepEqual({ x: to.x, right: to.right }, barOf(room), "the bar is on the whole tile");
      assertBarGlides(paints, from, to);
    });
  });
}
