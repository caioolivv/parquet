// SPDX-License-Identifier: GPL-3.0-or-later

// Monitors of different resolutions and scales: a window alone on a monitor
// fills exactly that monitor's work area (less the outer gaps), whatever its
// size, also after the monitor's scale changes at runtime. The small and
// fractionally scaled displays (#157) are a 1280x720 panel at 100% and a
// 1920x1080 one at 125%, 150% and 167%, 1536x864, 1280x720 and 1152x648
// logical. At those scales the window under a stack's tab bar starts on a
// whole physical pixel; with a 34px bar it started on half of one at 125%,
// a dark seam.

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

// Mutter's own value for the scale it offers as 167%.
const SCALE_167 = 1.6666666269302368;

// The 720p monitor stays at 100% on the left, so the scaled one starts at
// x=1280 and the two stay adjacent at every scale.
async function scaleTo(s: Session, scale: number): Promise<void> {
  await s.applyMonitors([
    { x: 0, y: 0, primary: false, connector: "Meta-0" },
    { x: 1280, y: 0, scale, primary: true, connector: "Meta-1" },
  ]);
  await s.waitFor(
    async () => ({ state: await s.displayState(), mons: await s.monitors() }),
    ({ state, mons }) =>
      state.logical.some((l) => l.connectors[0] === "Meta-1" && l.scale === scale && l.x === 1280) &&
      mons.some((m) => m.geometry.x === 1280 && m.geometry.width === Math.round(1920 / scale)),
    { what: `the scale ${scale} to apply` },
  );
}

for (const [client, flags] of [
  ["", []],
  [", slow client", ["--slow-commit", "70"]],
] as const) {
  test(`monitor sizes: 1280x720 beside 1920x1080 at 125%, 150% and 167%${client}`, async (t) => {
    await withSession(t, { monitors: 2, flags: ["size=1280x720,1920x1080"] }, async (s) => {
      s.spawn("2", "100", "1", ...flags);
      await s.waitForWindows(2);
      await s.settled();

      for (const scale of [1.25, 1.5, SCALE_167]) {
        await scaleTo(s, scale);
        await spreadOnePerMonitor(s);
        await eachAloneFillsItsMonitor(s, `at scale ${scale}`);
      }
    });
  });
}

for (const [client, flags] of [
  ["", []],
  [", slow client", ["--slow-commit", "70"]],
] as const) {
  test(`monitor sizes: the window under a top-row stack starts on a whole pixel${client}`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("2", "100", "1", ...flags);
      await s.waitForWindows(2);
      const [, right] = (await s.settled()).sort((x, y) => x.frame.x - y.frame.x);
      await s.focus(right.title);
      await s.keys("Super_L", "Shift_L", "Alt_L", "h");
      await s.waitFor(
        () => s.stackThumbnails(),
        (tabs) => tabs.length === 2,
        { what: "two stack tabs" },
      );

      for (const scale of [1.25, 1.5, SCALE_167]) {
        await s.applyMonitors([{ x: 0, y: 0, scale, primary: true, connector: "Meta-0" }]);
        const width = Math.round(1920 / scale);
        await s.waitFor(
          () => s.monitors(),
          (mons) => mons[0].geometry.width === width,
          { what: `the scale ${scale} to apply` },
        );
        const ws = await s.waitFor(
          () => s.settled(),
          (all) => all.every((w) => w.frame.width === width - 2 * GAP),
          { what: `at scale ${scale}: the stack filling the monitor`, timeoutMs: 15000 },
        );
        for (const w of ws) {
          const physical = w.frame.y * scale;
          assert.ok(
            Math.abs(physical - Math.round(physical)) < 0.01,
            `at scale ${scale}: ${w.title} starts at ${w.frame.y} logical, ${physical} physical`,
          );
        }
      }
    });
  });
}
