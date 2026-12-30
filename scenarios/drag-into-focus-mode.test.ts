// SPDX-License-Identifier: GPL-3.0-or-later

// #273: a window dragged off a monitor with tiling off onto one in focus mode
// floats where it is dropped, like a floating window. With Ctrl it joins the
// strip; that one passes without the fix too.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { toggle, waitForMode } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Rect, type Session, type WindowState, withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

// Two windows in focus mode on the second monitor, and one with tiling off on
// the first: [dragged, ...the two].
async function setUp(s: Session, flags: string[]): Promise<WindowState[]> {
  await s.clearMinimizeBinding();
  const all = (await openInTurn(s, 3, [], flags)).sort((a, b) => a.title.localeCompare(b.title));
  const [dragged, ...rest] = all;
  for (const w of rest) {
    await s.focus(w.title);
    await s.waitFor(
      async () => {
        await s.keys("Super_L", "Alt_L", "l");
        return (await s.settled()).find((x) => x.id === w.id)!.monitor;
      },
      (m) => m === 1,
      { what: `${w.title} on the second monitor` },
    );
  }
  await toggle(s);
  await waitForMode(s, true);
  await s.focus(dragged.title);
  await s.keys("Shift_L", "Super_L", "t");
  await s.waitFor(
    () => s.snapshot(),
    (sn) => (sn.noTiling?.length ?? 0) === 1,
    { what: "tiling off" },
  );
  const now = await s.settled();
  return [dragged, ...rest].map((w) => now.find((x) => x.id === w.id)!);
}

// Drags the window onto the second monitor; returns where it should land.
async function dragAcross(s: Session, w: WindowState, ctrl: boolean): Promise<Rect> {
  const other = (await s.monitors())[1].geometry;
  const from: [number, number] = [w.frame.x + Math.round(w.frame.width / 2), w.frame.y + 12];
  const to: [number, number] = [other.x + 900, other.y + 300];
  await s.drag(w.id, from, to, { ctrl });
  return { ...w.frame, x: w.frame.x + to[0] - from[0], y: w.frame.y + to[1] - from[1] };
}

for (const flags of [[], ["--slow-commit", "150"]]) {
  const client = flags.length ? ", slow client" : "";
  test(`drag into focus mode: from tiling off, a window floats where it is dropped${client}`, async (t) => {
    await withSession(t, { monitors: 2 }, async (s) => {
      const [dragged, ...rest] = await setUp(s, flags);
      const { centered } = (await s.snapshot()).focusMode![0];
      const expected = await dragAcross(s, dragged, false);
      await s.waitFor(
        () => s.snapshot(),
        (sn) => sn.floating.some((f) => f.id === dragged.id),
        { what: "the window floating" },
      );
      const after = await s.settled();
      assert.equal(
        rect(after.find((w) => w.id === dragged.id)!.frame),
        rect(expected),
        "where it was dropped",
      );
      assert.equal((await s.snapshot()).focusMode![0].centered.id, centered.id, "the same window centered");
      for (const w of rest) {
        assert.equal(rect(after.find((x) => x.id === w.id)!.frame), rect(w.frame), `${w.title} stays`);
      }
      assert.deepEqual(await checkInvariants(s), []);
    });
  });
}

test("drag into focus mode: from tiling off with Ctrl, a window joins it", async (t) => {
  await withSession(t, { monitors: 2 }, async (s) => {
    const [dragged] = await setUp(s, []);
    await dragAcross(s, dragged, true);
    await s.waitFor(
      () => s.snapshot(),
      (sn) => sn.tiles.some((x) => x.id === dragged.id && x.monitor === 1),
      { what: "the window in focus mode's layout" },
    );
    await s.settled();
    const { floating, focusMode } = await s.snapshot();
    assert.ok(!floating.some((f) => f.id === dragged.id));
    assert.equal(focusMode![0].centered.id, dragged.id, "focused, so in the center");
    assert.deepEqual(await checkInvariants(s), []);
  });
});
