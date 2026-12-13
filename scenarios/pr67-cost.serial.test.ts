// SPDX-License-Identifier: GPL-3.0-or-later

// PR-67's measurements: what the shell costs at rest and over a scripted
// session, and how much work the extension does in it. Nothing here asserts a
// cost, which depends on the machine and its power profile; the counts that
// must hold are in pr67-work.test.ts. Minutes long, so it only runs when asked:
//
//   PR67_MEASURE=1 TEST_LOG_LEVEL=info SCENARIO_FILES=pr67-cost \
//     PR67_OUT=/tmp/pr67.jsonl npm run test:scenarios
//
// PR67_IDLE_S (default 60) is the idle window, PR67_SIZE and PR67_SCALE the
// monitor (e.g. 3840x2160 and 2), PR67_ANIMATIONS=off GNOME's animations
// off. Record the power profile with the numbers.

import { appendFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { type Cost, type Session, UUID, withSession } from "./lib/session.js";

const IDLE_S = Number(process.env.PR67_IDLE_S) || 60;
const SIZE = process.env.PR67_SIZE ?? "1920x1080";
const SCALE = Number(process.env.PR67_SCALE) || 1;
const flags = [`size=${SIZE}`];

const measure = { ok: (): boolean => process.env.PR67_MEASURE === "1", reason: "a measurement: set PR67_MEASURE=1" };

// Sleeps are the measurement here: polling for a condition would be part of
// the cost measured.
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function report(t: TestContext, label: string, a: Cost, b: Cost): void {
  const seconds = (b.atUs - a.atUs) / 1e6;
  const done: Record<string, number> = {};
  if (a.report && b.report) {
    for (const [key, value] of Object.entries(b.report.work)) {
      const delta = value - a.report.work[key as keyof typeof a.report.work];
      if (delta !== 0) done[key] = delta;
    }
  }
  const row = {
    label,
    size: SIZE,
    scale: SCALE,
    log: process.env.TEST_LOG_LEVEL ?? "debug",
    animations: process.env.PR67_ANIMATIONS ?? "on",
    seconds: Number(seconds.toFixed(2)),
    mainMs: Number(((b.mainNs - a.mainNs) / 1e6).toFixed(1)),
    processMs: (b.processTicks - a.processTicks) * 10,
    wakeups: b.wakeups - a.wakeups,
    pending: b.report?.pending ?? null,
    traces: b.report?.traces ?? null,
    work: done,
  };
  t.diagnostic(JSON.stringify(row));
  if (process.env.PR67_OUT) appendFileSync(process.env.PR67_OUT, JSON.stringify(row) + "\n");
}

async function measured(t: TestContext, s: Session, label: string, run: () => Promise<unknown>, restMs: number): Promise<void> {
  const before = await s.cost();
  await run();
  await sleep(restMs);
  report(t, label, before, await s.cost());
}

async function scaled(s: Session): Promise<void> {
  if (process.env.PR67_ANIMATIONS === "off") {
    await s.eval(`new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.interface"})
      .set_boolean("enable-animations", false); 0`);
  }
  if (SCALE === 1) return;
  await s.applyMonitors([{ x: 0, y: 0, scale: SCALE, primary: true, connector: "Meta-0" }]);
  await s.settled();
}

async function idle(t: TestContext, s: Session, label: string): Promise<void> {
  // Past the debug traces a spawn starts (10s), which are not idle work.
  await sleep(11000);
  await measured(t, s, "read cost", () => Promise.resolve(), 0);
  await measured(t, s, `idle, ${label}`, () => sleep(IDLE_S * 1000), 0);
}

async function setEnabled(s: Session, on: boolean): Promise<void> {
  await s.eval(`Main.extensionManager.${on ? "enableExtension" : "disableExtension"}("${UUID}"); 0`);
}

for (const [label, extra, focusMode] of [
  ["static windows", [], false],
  ["animating windows", ["--animate"], false],
  ["focus mode, animating", ["--animate"], true],
] as const) {
  // Four idle windows: past the runner's per-test timeout.
  test(`PR-67 cost: idle, ${label}`, { timeout: (IDLE_S + 30) * 4000 + 60000 }, async (t) => {
    await withSession(t, { flags, requires: [measure] }, async (s) => {
      await scaled(s);
      s.spawn("3", "300", "1", ...extra);
      await s.waitForWindows(3);
      await s.settled();
      if (focusMode) await s.keys("Shift_L", "Super_L", "f");
      // Twice each, alternating: an idle minute in this sandbox varies by
      // more than what is being looked for.
      for (const round of [1, 2]) {
        await idle(t, s, `${label}, extension on #${round}`);
        await setEnabled(s, false);
        await idle(t, s, `${label}, extension off #${round}`);
        if (round === 1) {
          await setEnabled(s, true);
          await s.settled();
          if (focusMode) await s.keys("Shift_L", "Super_L", "f");
        }
      }
    });
  });
}

test("PR-67 cost: a scripted session", async (t) => {
  await withSession(t, { flags, requires: [measure] }, async (s) => {
    await scaled(s);
    await s.clearMinimizeBinding();
    await measured(t, s, "read cost", () => Promise.resolve(), 0);
    await measured(t, s, "open 4", async () => {
      s.spawn("4", "300", "1");
      await s.waitForWindows(4);
    }, 2000);
    const [first] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x || a.frame.y - b.frame.y);
    await s.focus(first.title);
    await sleep(1000);
    await measured(t, s, "swap", () => s.keys("Super_L", "Shift_L", "l"), 1000);
    await measured(t, s, "swap back", () => s.keys("Super_L", "Shift_L", "h"), 1000);
    await measured(t, s, "focus", () => s.keys("Super_L", "l"), 1000);
    await measured(t, s, "keyboard resize", () => s.keys("Super_L", "Control_L", "l"), 1000);
    const left = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x || a.frame.y - b.frame.y)[0];
    const edge: [number, number] = [left.frame.x + left.frame.width - 2, left.frame.y + 100];
    await measured(t, s, "drag-resize", () =>
      s.drag(left.id, edge, [edge[0] + 200, edge[1]], { op: "RESIZING_E", steps: 60, stepMs: 16 }), 1000);
    await measured(t, s, "close 2", async () => {
      const ws = await s.windows();
      await s.closeWindow(ws[0].id);
      await s.closeWindow(ws[1].id);
    }, 1000);
  });
});

test("PR-67 cost: a spawn burst", async (t) => {
  await withSession(t, { flags, requires: [measure] }, async (s) => {
    await scaled(s);
    await measured(t, s, "burst of 8", async () => {
      s.spawn("8", "30", "1");
      await s.waitForWindows(8);
    }, 3000);
    await measured(t, s, "re-tile 8 (gap change)", () => s.setSetting("gap-inner", "i", 30), 1500);
  });
});

test("PR-67 cost: a monitor unplugged and plugged back", async (t) => {
  await withSession(t, { monitors: 2, requires: [measure] }, async (s) => {
    s.spawn("6", "300", "1");
    await s.waitForWindows(6);
    const windows = (await s.settled()).sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height);
    for (const w of windows.slice(0, 3)) {
      await s.focus(w.title);
      await s.keys("Super_L", "Alt_L", "l");
      await s.settled();
    }
    await measured(t, s, "unplug", () =>
      s.applyMonitors([{ x: 0, y: 0, primary: true, connector: "Meta-0" }]), 2000);
    await measured(t, s, "replug", () => s.applyMonitors([
      { x: 0, y: 0, primary: true, connector: "Meta-0" },
      { x: 1920, y: 0, primary: false, connector: "Meta-1" },
    ]), 2000);
  });
});
