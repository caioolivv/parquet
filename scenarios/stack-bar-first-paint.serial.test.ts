// SPDX-License-Identifier: GPL-3.0-or-later

// A stack's tab bar is in its place above its window at every paint of a move,
// a swap and a rotation, the first included (#213): the same height, the same
// offset from the window as at rest and as wide, the only one drawn, with its
// tabs opaque and its text not stretched, and the focus border is on the
// window. Serial: it samples every paint.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { PROBE, type Sample, STOP } from "./lib/barPaints.js";
import { withSession } from "./lib/session.js";
import { openInTurn } from "./lib/steps.js";

const CASES = [
  { name: "a move to the other side", keys: ["Super_L", "Alt_L", "h"] },
  { name: "a move into another shape", keys: ["Super_L", "Alt_L", "j"] },
  { name: "a swap", keys: ["Super_L", "Shift_L", "h"] },
  { name: "a rotation", keys: ["Super_L", "e"] },
];

async function paintsOf(t: TestContext, flags: string[], keys: string[]): Promise<void> {
  await withSession(t, {}, async (s) => {
    await s.setAnimations(true);
    const [, , w3] = (await openInTurn(s, 3, flags)).sort((a, b) => a.title.localeCompare(b.title));
    await s.focus(w3.title);
    await s.keys("Super_L", "Shift_L", "Alt_L", "k");
    await s.waitFor(
      () => s.stackThumbnails(),
      (tabs) => tabs.length === 2,
      { what: "two stack tabs" },
    );
    await s.settled();

    await s.eval(PROBE);
    await s.keys(...keys);
    await s.waitFor(
      () => s.eval<number>("__parquetBarPaints.paints.filter(p => p.moving).length"),
      (n) => n > 0,
      { what: "the window to animate" },
    );
    await s.settled();
    const { rest, paints } = await s.eval<{ rest: Sample; paints: Sample[] }>(STOP);

    assert.ok(rest.shown, "the bar is shown before the key");
    const off = paints.flatMap((p, paint) => {
      const fits =
        p.shown &&
        (["dx", "dy", "dw", "height"] as const).every((k) => Math.abs(p[k] - rest[k]) <= 2) &&
        (["bars", "tabs", "opacity", "stretched"] as const).every((k) => p[k] === rest[k]);
      return fits ? [] : [{ paint, ...p }];
    });
    assert.ok(
      off.length === 0,
      `the bar stays on its window: ${off.length} of ${paints.length} paints off ${JSON.stringify(rest)}: ` +
        JSON.stringify(off.slice(0, 6)),
    );
    // The ring is scaled with its window, up to twice as thick in these.
    const ringOff = paints.flatMap((p, paint) =>
      p.border?.every((v, i) => Math.abs(v - rest.border![i]) <= 7) ? [] : [{ paint, border: p.border }],
    );
    assert.ok(
      ringOff.length === 0,
      `the focus border stays on its window: ${ringOff.length} of ${paints.length} paints off ` +
        `${JSON.stringify(rest.border)}: ${JSON.stringify(ringOff.slice(0, 6))}`,
    );
  });
}

for (const { client, flags } of [
  { client: "", flags: [] },
  { client: " of a slow client", flags: ["--slow-commit", "70"] },
]) {
  for (const { name, keys } of CASES) {
    test(`stack bar: in its place at every paint of ${name}${client}`, async (t) => {
      await paintsOf(t, flags, keys);
    });
  }
}
