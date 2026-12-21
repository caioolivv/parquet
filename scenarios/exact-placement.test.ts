// SPDX-License-Identifier: GPL-3.0-or-later

// A window left 1px off its tile must be put back. LayoutApplier's ±1px
// tolerance (against a whole-grid pulse) must decide only whether to animate,
// not whether to send the frame at all: otherwise, once the target has been
// asked for, no later relayout asks again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect, tileFor } from "./lib/assert.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";

const CORRECTION = /via none \(1px correction\)/;

const meta = (id: number): string =>
  `global.get_window_actors().map(a => a.meta_window).find(w => Number(w.get_id()) === ${id})`;

async function leftOfPair(s: Session): Promise<WindowState> {
  s.spawn("2", "100", "1");
  await s.waitForWindows(2);
  const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  return left;
}

async function byId(s: Session, id: number): Promise<WindowState> {
  const w = (await s.windows()).find((x) => x.id === id);
  if (!w) throw new Error(`window ${id} gone`);
  return w;
}

// A relayout that leaves every target as it was: a focus-mode setting, with
// focus mode off.
async function relayout(s: Session, fraction: number): Promise<void> {
  const mark = s.logMark();
  await s.setSetting("focus-mode-fraction", "d", fraction);
  await s.waitForLog(/apply: \d+ frames/, mark);
  await s.settled();
}

async function assertOnTile(s: Session, id: number): Promise<void> {
  const w = await byId(s, id);
  const tile = tileFor(await s.snapshot(), id);
  assert.ok(tile, `no tile for ${w.title}`);
  assert.equal(rect(w.frame), rect(tile), `${w.title} is not on its tile`);
}

// Mutter does this itself to a window when a monitor comes back (see
// monitor-hotplug): here it is done by hand, so it happens every run.
test("exact placement: a window nudged 1px off its tile is put back", async (t) => {
  await withSession(t, {}, async (s) => {
    const { id, frame } = await leftOfPair(s);
    const nudge = async (): Promise<void> => {
      await s.eval(`${meta(id)}.move_resize_frame(
        false, ${frame.x - 1}, ${frame.y}, ${frame.width}, ${frame.height}); 0`);
      await s.waitFor(
        () => byId(s, id),
        (w) => w.frame.x === frame.x - 1,
        { what: "the nudge" },
      );
    };
    const corrections = (mark: number): number => s.logSince(mark).filter((l) => CORRECTION.test(l)).length;

    const mark = s.logMark();
    await nudge();
    await relayout(s, 0.61);
    await assertOnTile(s, id);
    assert.equal(corrections(mark), 1, "one correction for the drift");

    // Nothing drifted since: nothing more is sent.
    await relayout(s, 0.62);
    assert.equal(corrections(mark), 1, "no correction without a drift");

    // The same drift again is corrected again.
    await nudge();
    await relayout(s, 0.63);
    await assertOnTile(s, id);
    assert.equal(corrections(mark), 2, "one correction for the second drift");
  });
});

// The tile moves by a pixel while the window is maximized, so the frame it
// restores to is 1px off.
test("exact placement: a window un-maximized 1px off its new tile lands on it", async (t) => {
  await withSession(t, {}, async (s) => {
    const left = await leftOfPair(s);
    await s.focus(left.title);
    await s.eval(`${meta(left.id)}.maximize(); 0`);
    await s.waitFor(
      () => byId(s, left.id),
      (w) => w.maximized,
      { what: "the window maximized" },
    );
    await s.settled();
    // Inner gap +2: each tile loses 1px on its inner edge, and nothing else.
    await s.setSetting("gap-inner", "i", 10);
    await s.settled();

    await s.eval(`${meta(left.id)}.unmaximize(); 0`);
    await s.waitFor(
      () => byId(s, left.id),
      (w) => !w.maximized,
      { what: "the window un-maximized" },
    );
    await s.settled();
    await assertOnTile(s, left.id);
  });
});
