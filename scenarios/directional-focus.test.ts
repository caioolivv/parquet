// SPDX-License-Identifier: GPL-3.0-or-later

// Directional focus: Super+H/J/K/L focuses the nearest window in
// that direction, by center, among those that overlap the focused one on the
// other axis, across monitors too. With none, focus stays put. Checked from
// every window, in every direction, on two monitors.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const KEYS = { left: "h", down: "j", up: "k", right: "l" } as const;
type Dir = keyof typeof KEYS;

// The windows focus may go to: every nearest candidate (ties allowed).
function expected(from: WindowState, all: WindowState[], dir: Dir): number[] {
  const c = (w: WindowState): [number, number] => [
    w.frame.x + w.frame.width / 2,
    w.frame.y + w.frame.height / 2,
  ];
  const [fx, fy] = c(from);
  const f = from.frame;
  const scored = all
    .filter((w) => w.id !== from.id)
    .flatMap((w) => {
      const [cx, cy] = c(w);
      const g = w.frame;
      const overlapsY = g.y < f.y + f.height && g.y + g.height > f.y;
      const overlapsX = g.x < f.x + f.width && g.x + g.width > f.x;
      const d =
        dir === "right"
          ? cx > fx && overlapsY
            ? cx - fx
            : null
          : dir === "left"
            ? cx < fx && overlapsY
              ? fx - cx
              : null
            : dir === "down"
              ? cy > fy && overlapsX
                ? cy - fy
                : null
              : cy < fy && overlapsX
                ? fy - cy
                : null;
      return d === null ? [] : [{ id: w.id, d }];
    });
  if (scored.length === 0) return [];
  const best = Math.min(...scored.map((x) => x.d));
  return scored.filter((x) => x.d === best).map((x) => x.id);
}

test("focus: Super+H/J/K/L reaches the nearest window in each direction", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    await s.clearMinimizeBinding();
    // Three windows on monitor 0, then the rightmost moved to monitor 1, then
    // a fourth opened next to it there: two per monitor.
    const rightmost = (await openInTurn(s, 3)).sort((a, b) => b.frame.x - a.frame.x)[0];
    await s.focus(rightmost.title);
    await s.keys("Super_L", "Alt_L", "l");
    await s.waitFor(
      () => s.window(rightmost.title),
      (w) => w.monitor === 1,
      { what: "a window on monitor 1" },
    );
    await s.settled();
    s.spawn("1", "0", "1");
    await s.waitFor(
      () => s.windows(),
      (ws) => ws.length === 4,
      { what: "the fourth window" },
    );
    const ws = await s.settled();
    assert.deepEqual([...new Set(ws.map((w) => w.monitor))].sort(), [0, 1], "windows on both monitors");

    const misses: string[] = [];
    for (const from of ws) {
      for (const dir of Object.keys(KEYS) as Dir[]) {
        await s.eval(`global.get_window_actors().map(a => a.meta_window)
          .find(w => Number(w.get_id()) === ${from.id}).activate(global.get_current_time()); 0`);
        await s.waitFor(
          () => s.focusedId(),
          (id) => id === from.id,
          { what: `window ${from.id} focused` },
        );
        await s.settled();
        const want = expected(from, ws, dir);
        await s.keys("Super_L", KEYS[dir]);
        const got =
          want.length === 0
            ? (await s.settled(), await s.focusedId())
            : await s
                .waitFor(
                  () => s.focusedId(),
                  (id) => id !== from.id,
                  {
                    what: `focus to leave ${from.title} going ${dir}`,
                  },
                )
                .catch(() => from.id);
        const ok = want.length === 0 ? got === from.id : want.includes(got ?? -1);
        if (!ok)
          misses.push(
            `from ${from.title} (${from.id}) ${dir}: got ${got}, want ${want.length ? want.join("|") : "no change"}`,
          );
      }
    }
    assert.deepEqual(misses, [], "directional focus");
    // Nothing moved: focus changes only focus.
    const after = await s.settled();
    for (const w of ws)
      assert.deepEqual(after.find((x) => x.id === w.id)?.frame, w.frame, `${w.title} moved`);
  });
});
