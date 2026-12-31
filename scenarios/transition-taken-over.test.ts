// SPDX-License-Identifier: GPL-3.0-or-later

// A keyboard grab or a minimize takes over a window whose slow client has not
// answered quick swaps yet (#283), as it waits behind its snapshot or is drawn
// stretched. The rest of what can interrupt it is in transition-interrupted.

import assert from "node:assert/strict";
import { test } from "node:test";

import { SWAPS } from "./lib/transition-flash.js";
import {
  assertAtRest,
  assertFollowed,
  assertNothingLeft,
  type Hit,
  interrupted,
  isWindow,
  REST,
} from "./lib/transition-interrupted.js";

for (const when of ["waiting", undefined] as const) {
  test(`${when ?? "stretched"} window: moved from the keyboard, it follows its frame`, async (t) => {
    let id = 0;
    const lines = await interrupted(
      t,
      // It eases to its frame, away from the tile it leaves.
      { when, keys: ["Alt_L", "F7"], arrow: "Right", unchecked: "interrupted" },
      async (s) => {
        const hit = await s.waitFor(
          () => s.eval<Hit>("__parquetHit"),
          (h) => h.released,
          { what: "the keyboard grab over" },
        );
        assert.ok(hit.grabbed, "the grab began");
        id = hit.id;
        // Such a move is not a drop: the window stays where it was put.
        await s.settled(REST);
        await assertNothingLeft(s);
      },
      // There and back while it waits: its frame is at its tile as the wait ends.
      when ? SWAPS.slice(0, 2) : SWAPS,
    );
    assertFollowed(lines, id);
  });
}

test("waiting window: minimized before the stretch, the shell shrinks it", async (t) => {
  await interrupted(
    t,
    { when: "waiting", js: "w.minimize();", unchecked: "interrupted" },
    async (s, { id }) => {
      await s.waitFor(
        () => s.eval<boolean>(`!${isWindow(id)}.get_compositor_private().visible`),
        (hidden) => hidden,
        { what: "the window hidden" },
      );
      const { scales } = await s.eval<Hit>("__parquetHit");
      assert.ok(Math.min(...scales) < 0.1, `shrunk: ${scales.map((v) => v.toFixed(2)).join(" ")}`);
      await assertAtRest(s);
      await s.eval(`${isWindow(id)}.unminimize(); 0`);
      const ws = await assertAtRest(s);
      assert.ok(!ws.find((w) => w.id === id)!.minimized, "restored");
    },
    SWAPS.slice(0, 2),
  );
});
