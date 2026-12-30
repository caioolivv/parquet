// SPDX-License-Identifier: GPL-3.0-or-later

// The bar of a one-window tile that becomes a stack fades in as it rides down
// with its window (#206). Serial: it counts intermediate opacity paints.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { assertCommittedInTime } from "./lib/assert.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { pair, PROBE, type Sample, STACK, STOP } from "./lib/stack-bar-entrance.js";

async function ctrlDrop(s: Session, a: WindowState, b: WindowState): Promise<void> {
  const { x, y, width } = a.frame;
  await s.drag(
    a.id,
    [x + Math.round(width / 2), y + 12],
    [b.frame.x + Math.round(b.frame.width / 2), b.frame.y + Math.round(b.frame.height / 2)],
    { ctrl: true },
  );
}

async function entrance(t: TestContext, flags: string[], drop: boolean): Promise<void> {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [a, b] = await pair(s, flags);
    const mark = s.logMark();
    await s.eval(PROBE);
    if (drop) await ctrlDrop(s, a, b);
    else await s.keys(...STACK);
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.settled();
    const paints = (await s.eval<Sample[]>(STOP)).filter((p) => p.bar !== null);

    const opacities = paints.map((p) => p.bar!);
    const seen = JSON.stringify(opacities);
    assert.ok(opacities[0] < 80, `the bar starts faint: ${seen}`);
    assert.ok(new Set(opacities.filter((o) => o > 0 && o < 255)).size >= 3, `and fades in: ${seen}`);
    assert.ok(
      opacities.every((o, i) => i === 0 || o >= opacities[i - 1]),
      `never back: ${seen}`,
    );
    assert.equal(opacities.at(-1), 255, "and is opaque at the end");
    if (!drop) {
      if (flags.length) assertCommittedInTime(s.logSince(mark));
      const firstMove = paints.findIndex((p) => p.moved);
      assert.ok(firstMove >= 0, "the window moved");
      const moving = opacities.slice(firstMove);
      t.diagnostic(`first moving paint and after: ${JSON.stringify(moving)}`);
      assert.ok(moving[0] <= 90, `the bar starts faint with the window: ${JSON.stringify(moving)}`);
      assert.ok(new Set(moving.filter((o) => o > moving[0] && o < 255)).size >= 2, "continues fading");
      assert.ok(
        paints
          .slice(0, firstMove)
          .filter((p) => p.waiting)
          // 1 where the fade starts, which shows nothing.
          .every((p) => p.bar !== null && p.bar <= 1),
        "the bar stays transparent while the window waits for its commit",
      );
    }
    const squared = paints.filter((p) => p.tab !== null && Math.abs(p.tab - p.bar!) > 2);
    assert.deepEqual(squared, [], "the tabs fade with the bar, not a second time");
    const last = paints.at(-1)!;
    assert.ok(Math.abs(last.dx) <= 1 && Math.abs(last.dw) <= 1, `on its window: ${JSON.stringify(last)}`);
  });
}

for (const { way, drop, slow } of [
  // A 20ms delay leaves room in the 100ms commit wait for a whole tile's redraw,
  // 40-60ms under power-saver, and still has the bar wait for a few paints.
  { way: "a stack key", drop: false, slow: "20" },
  { way: "a Ctrl-drop", drop: true, slow: "70" },
]) {
  for (const { client, flags } of [
    { client: "", flags: [] },
    { client: " of a slow client", flags: ["--slow-commit", slow] },
  ]) {
    test(`stack bar: fades in as ${way} makes a stack${client}`, async (t) => {
      await entrance(t, flags, drop);
    });
  }
}
