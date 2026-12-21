// SPDX-License-Identifier: GPL-3.0-or-later

// Monitors of different resolutions and scales: a window alone on a monitor
// fills exactly that monitor's work area (less the outer gaps), whatever its
// size, also after the monitor's scale changes at runtime.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rect } from "./lib/assert.js";
import { type Rect, type Session, withSession } from "./lib/session.js";

const GAP = 8;
const filled = (a: Rect): Rect => ({
  x: a.x + GAP,
  y: a.y + GAP,
  width: a.width - 2 * GAP,
  height: a.height - 2 * GAP,
});

async function eachAloneFillsItsMonitor(s: Session, what: string): Promise<void> {
  const mons = await s.monitors();
  const ws = await s.waitFor(
    () => s.settled(),
    (all) => all.every((w) => rect(w.frame) === rect(filled(mons[w.monitor].workArea))),
    { what: `${what}: each window filling its monitor`, timeoutMs: 15000 },
  );
  assert.deepEqual([...new Set(ws.map((w) => w.monitor))].sort(), [0, 1], `${what}: one window per monitor`);
}

// With both windows on one monitor, moves the one nearer the other monitor
// there (Super+Alt+H/L). Does nothing if they are already apart.
async function spreadOnePerMonitor(s: Session): Promise<void> {
  const ws = await s.settled();
  if (new Set(ws.map((w) => w.monitor)).size === 2) return;
  const mons = await s.monitors();
  const home = ws[0].monitor;
  const other = 1 - home;
  const rightward = mons[other].geometry.x > mons[home].geometry.x;
  const mover = [...ws].sort((a, b) => (rightward ? b.frame.x - a.frame.x : a.frame.x - b.frame.x))[0];
  await s.focus(mover.title);
  await s.keys("Super_L", "Alt_L", rightward ? "l" : "h");
  await s.waitFor(
    () => s.window(mover.title),
    (w) => w.monitor === other,
    { what: "a window on the other monitor" },
  );
}

test("monitor sizes: 1920x1080 beside 2560x1440, then scale 2", async (t) => {
  await withSession(t, { monitors: 2, flags: ["size=1920x1080,2560x1440"] }, async (s) => {
    const mons = await s.monitors();
    assert.deepEqual(mons.map((m) => m.geometry.width).sort(), [1920, 2560], "two monitor sizes");

    s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await spreadOnePerMonitor(s);
    await eachAloneFillsItsMonitor(s, "at scale 1");

    // Scale the right-hand monitor to 2 (temporary config): its logical size
    // halves, and its window must follow.
    const state = await s.displayState();
    const byX = [...state.logical].sort((a, b) => a.x - b.x);
    const [leftM, rightM] = byX;
    await s.applyMonitors([
      { x: 0, y: 0, primary: leftM.primary, connector: leftM.connectors[0] },
      // The left monitor stays at scale 1, so the right one starts where its
      // pixels end.
      {
        x: mons.find((m) => m.geometry.x === 0)!.geometry.width,
        y: 0,
        scale: 2,
        primary: rightM.primary,
        connector: rightM.connectors[0],
      },
    ]);
    await s.waitFor(
      () => s.monitors(),
      (m) => m.some((x) => x.geometry.width < 1920),
      { what: "the scale to apply" },
    );
    // Mutter moves windows back to their preferred monitor as the
    // configuration changes (see docs/mutter.md, "Workspaces and monitors"),
    // so put one window on each monitor again before checking.
    await spreadOnePerMonitor(s);
    await eachAloneFillsItsMonitor(s, "at scale 2");
  });
});
