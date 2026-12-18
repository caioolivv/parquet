// SPDX-License-Identifier: GPL-3.0-or-later

// Issue #113: the `animation-speed` setting scales the length of the
// extension's own animations, live. A keyboard move eases for 150ms at the
// normal speed (pr80-motion-timing); at "fast" it takes about 120ms, and at
// "slow" about 195ms.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";

const RIGHT = ["Super_L", "Alt_L", "l"];
const LEFT = ["Super_L", "Alt_L", "h"];

// How long the move's ease ran, at `speed`.
async function moveMs(s: Session, speed: string, chord: string[]): Promise<number[]> {
  await s.setSetting("animation-speed", "s", speed);
  await s.settled();
  const mark = (await s.animations()).reduce((m, r) => Math.max(m, r.seq), 0);
  await s.keys(...chord);
  await s.settled();
  const records = await s.waitFor(() => s.animations(mark), (r) => r.some((x) => x.frames !== null), {
    what: "the move's animation",
  });
  return records.filter((r) => r.frames !== null).map((r) => r.frames!.ranMs);
}

test("issue #113: the animation speed setting scales how long a move eases", async (t) => {
  await withSession(t, {}, async (s) => {
    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    const ws = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
    await s.clearMinimizeBinding();
    await s.animations();
    await s.focus(ws[0].title);
    await s.settled();

    const fast = await moveMs(s, "fast", RIGHT);
    for (const ms of fast) assert.ok(ms >= 90 && ms <= 150, `fast: eased for ${ms}ms, not about 120`);

    // Back the other way, slowly.
    const slow = await moveMs(s, "slow", LEFT);
    for (const ms of slow) assert.ok(ms >= 170 && ms <= 240, `slow: eased for ${ms}ms, not about 195`);
  });
});
