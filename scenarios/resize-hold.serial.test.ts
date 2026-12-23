// SPDX-License-Identifier: GPL-3.0-or-later

// #116: a tap of a resize shortcut takes one step; held, it goes on smoothly
// until the key or a modifier is let go, the room runs out or the window can
// no longer be resized. Without the hold, the held scenarios see steps behind
// the key-repeat delay, and nothing stops the resize but the release.
// Serial: it measures the pace of the resize and the pauses in it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { PROBE, type Sample, STOP } from "./lib/barPaints.js";
import { checkInvariants } from "./lib/invariants.js";
import { atRest, hold, letGo, pair, ratio } from "./lib/resize-hold.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";
import { parseTrace, type TraceEntry } from "./lib/trace.js";

// The width of the split: the work area of a 1920px monitor.
const SPAN = 1920;

const STEP = 0.05 * SPAN;

// The left window's drawn width, each time it changes.
function widths(entries: TraceEntry[], id: number): Array<{ ms: number; width: number }> {
  const out: Array<{ ms: number; width: number }> = [];
  for (const e of entries) {
    if (e.id !== id || e.layer !== "actor" || !e.at || e.opacity === 0) continue;
    if (out.at(-1)?.width !== e.at.width) out.push({ ms: Number(e.ms), width: e.at.width });
  }
  return out;
}

test("resize hold: a tap moves exactly one step", async (t) => {
  await withSession(t, {}, async (s) => {
    const [left] = await pair(s);
    for (const [key, width] of [
      ["l", left.frame.width + STEP],
      ["h", left.frame.width],
    ] as const) {
      await s.keys("Super_L", "Control_L", key);
      await atRest(s);
      assert.equal((await s.window(left.title)).frame.width, width, "one step");
    }
    // As long as an unhurried tap.
    await hold(s);
    await sleep(60);
    await letGo(s);
    await atRest(s);
    assert.equal((await s.window(left.title)).frame.width, left.frame.width + STEP, "one step");
  });
});

for (const [client, flags] of [
  ["", []],
  [" with a slow client", ["--slow-commit", "70"]],
] as const) {
  test(`resize hold: a held shortcut resizes steadily until let go${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      const [left] = await pair(s, [...flags]);
      // Narrow first, for room to hold.
      await hold(s, "h");
      await s.waitFor(
        () => ratio(s),
        (r) => r < 0.2,
        { what: "the left tile to narrow" },
      );
      await letGo(s, "h");
      await atRest(s);
      const start = (await s.window(left.title)).frame.width;

      await s.traceStart();
      await hold(s);
      await sleep(900);
      await letGo(s);
      const released = await ratio(s);
      await atRest(s);
      const trace = parseTrace(await s.traceStop());

      assert.equal(await ratio(s), released, "no drift after the release");
      const end = (await s.window(left.title)).frame.width;
      assert.ok(Math.abs(end - (released * SPAN - 12)) <= 2, `the window is at its tile: ${end}`);
      const seen = widths(trace, left.id);
      assert.ok(end > start + 6 * STEP, `held well past the step: ${start} to ${end}`);
      seen.forEach((w, i) => {
        assert.ok(i === 0 || w.width >= seen[i - 1].width - 2, `the edge went back: ${JSON.stringify(seen)}`);
      });
      const began = seen[1].ms;
      assert.ok(
        trace.every((e) => e.layer !== "clone" || e.opacity === 0 || Number(e.ms) < began + 500),
        "no snapshot but the step's",
      );
      // Past the step and the handover to the hold, up to the release.
      const steady = seen.filter((w) => w.width > start + STEP + 32);
      const pauses = seen.slice(2).map((w, i) => w.ms - seen[i + 1].ms);
      assert.ok(Math.max(...pauses) < (flags.length ? 350 : 80), `no pause: ${pauses.join()}`);
      const rate = (steady.at(-1)!.width - steady[0].width) / (steady.at(-1)!.ms - steady[0].ms);
      // Half the split a second; a slow client lags by its commits.
      const half = SPAN / 2000;
      assert.ok(Math.abs(rate - half) < (flags.length ? 0.3 : 0.1), `rate ${rate.toFixed(2)}px/ms`);
    });
  });
}

for (const [client, flags] of [
  ["", []],
  [" with a slow client", ["--slow-commit", "70"]],
] as const) {
  test(`resize hold: a stack's bar and the focus border follow the resized tile${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      await s.setAnimations(true);
      // One on the left, two one above the other on the right: stacked, those
      // two leave a side by side pair.
      const ws = (await openInTurn(s, 3, [...flags])).sort(
        (a, b) => b.frame.x - a.frame.x || a.frame.y - b.frame.y,
      );
      await s.focus(ws[0].title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "j");
      await s.settled();
      const from = await ratio(s);
      await s.eval(PROBE);
      // Wider, for a tile on the right of the split: the split moves left.
      await hold(s);
      await s.waitFor(
        () => ratio(s),
        (r) => r < from - 0.08,
        { what: "the held shortcut to widen the stack" },
      );
      await sleep(500);
      await letGo(s);
      await atRest(s);
      const { rest, paints } = await s.eval<{ rest: Sample; paints: Sample[] }>(STOP);
      assert.ok(rest.shown && paints.length > 20, `sampled ${paints.length} paints`);
      const off = paints.flatMap((p, paint) => {
        const fits =
          p.shown &&
          (["dx", "dy", "dw", "height"] as const).every((k) => Math.abs(p[k] - rest[k]) <= 2) &&
          (["bars", "tabs", "opacity"] as const).every((k) => p[k] === rest[k]);
        return fits ? [] : [{ paint, ...p }];
      });
      assert.ok(
        off.length === 0,
        `the bar stays on its window: ${off.length} of ${paints.length} paints off ${JSON.stringify(rest)}: ` +
          JSON.stringify(off.slice(0, 6)),
      );
      assert.deepEqual(await checkInvariants(s), []);
      const { frame } = await s.window(ws[0].title);
      // The ring is 3px outside the frame at the sandbox's scale.
      assert.deepEqual((await s.snapshot()).focusBorder?.rect, {
        x: frame.x - 3,
        y: frame.y - 3,
        width: frame.width + 6,
        height: frame.height + 6,
      });
      const bar = await s.eval<{ x: number; width: number }>(
        `const bar = global.window_group.get_children().find(a => a.name === "parquet-stack-strip")
        .get_children().find(a => a.name === "parquet-stack-bar");
      ({ x: Math.round(bar.get_transformed_position()[0]), width: Math.round(bar.width) })`,
      );
      assert.deepEqual(bar, { x: frame.x, width: frame.width }, "the bar spans the tile");
    });
  });
}
