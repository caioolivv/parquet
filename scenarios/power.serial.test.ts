// SPDX-License-Identifier: GPL-3.0-or-later

// PR-68's measurements: how each animation goes, action by action, under
// whatever power profile the machine is in. Nothing here asserts a figure,
// which depends on the machine. Switch the profile on the host:
//
//   powerprofilesctl launch -p power-saver env POWER_MEASURE=1 \
//     POWER_OUT=/tmp/power.jsonl TEST_LOG_LEVEL=info \
//     SCENARIO_FILES=power.serial npm run test:scenarios
//
// POWER_SIZE (default 1920x1080@60) and POWER_SCALE pick the monitor,
// POWER_REPEAT (default 10) the repetitions. Each repetition is one JSON line:
// the animations the extension finished (debugAnimations) and the main
// thread's time.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test } from "node:test";

import type { AnimationRecord } from "../src/model/Stats.js";
import { type Session, withSession } from "./lib/session.js";

const SIZE = process.env.POWER_SIZE ?? "1920x1080@60";
const SCALE = Number(process.env.POWER_SCALE) || 1;
const REPEAT = Number(process.env.POWER_REPEAT) || 10;

const measure = { ok: (): boolean => process.env.POWER_MEASURE === "1", reason: "a measurement: set POWER_MEASURE=1" };

// Sleeps, not polls: reading while an animation runs delays its frames.
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function profile(): string {
  try {
    return execFileSync("powerprofilesctl", ["get"]).toString().trim();
  } catch {
    return "unknown";
  }
}

async function lastSeq(s: Session): Promise<number> {
  const records = await s.animations();
  return records.length > 0 ? records[records.length - 1].seq : 0;
}

async function measured(
  s: Session,
  client: string,
  action: string,
  rep: number,
  run: () => Promise<unknown>,
  restMs = 900,
): Promise<void> {
  const mark = await lastSeq(s);
  const before = await s.cost();
  await run();
  await sleep(restMs);
  const after = await s.cost();
  const records: AnimationRecord[] = await s.animations(mark);
  const row = {
    profile: profile(),
    size: SIZE,
    scale: SCALE,
    client,
    action,
    rep,
    mainMs: Number(((after.mainNs - before.mainNs) / 1e6).toFixed(1)),
    records,
  };
  if (process.env.POWER_OUT) appendFileSync(process.env.POWER_OUT, JSON.stringify(row) + "\n");
}

async function setUp(s: Session, open: () => Promise<unknown>): Promise<void> {
  if (SCALE !== 1) {
    await s.applyMonitors([{ x: 0, y: 0, scale: SCALE, primary: true, connector: "Meta-0" }]);
  }
  await s.clearMinimizeBinding();
  await s.animations();
  await open();
  await s.settled();
  await sleep(1500);
}

// The actions on a layout of two windows, each undone by its partner so that
// every repetition starts from the same place.
async function actions(s: Session, client: string): Promise<void> {
  const [first] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
  await s.focus(first.title);
  await sleep(500);
  for (let rep = 0; rep < REPEAT; rep++) {
    await measured(s, client, "swap", rep, () => s.keys("Super_L", "Shift_L", "l"));
    await measured(s, client, "swap back", rep, () => s.keys("Super_L", "Shift_L", "h"));
    await measured(s, client, "resize grow", rep, () => s.keys("Super_L", "Control_L", "l"));
    await measured(s, client, "resize shrink", rep, () => s.keys("Super_L", "Control_L", "h"));
    await measured(s, client, "focus mode in", rep, () => s.keys("Shift_L", "Super_L", "f"));
    await measured(s, client, "focus mode out", rep, () => s.keys("Shift_L", "Super_L", "f"));
  }
}

for (const slow of [0, 40, 80, 120]) {
  const client = slow === 0 ? "fast" : `slow${slow}`;
  const extra = slow === 0 ? [] : ["--slow-commit", String(slow)];
  test(`PR-68 measure: ${client}`, { timeout: 60000 + REPEAT * 30000 }, async (t) => {
    await withSession(t, { flags: [`size=${SIZE}`], requires: [measure] }, async (s) => {
      await setUp(s, async () => {
        s.spawn("2", "300", "1", ...extra);
        await s.waitForWindows(2);
      });
      await actions(s, client);
      // A third window into the split, and closed again.
      for (let rep = 0; rep < REPEAT; rep++) {
        const known = new Set((await s.windows()).map((w) => w.id));
        await measured(s, client, "open", rep, async () => {
          s.spawn("1", "0", "1", ...extra);
          await s.waitForWindows(3);
        }, 1500);
        const added = (await s.settled()).find((w) => !known.has(w.id));
        if (!added) throw new Error("the new window did not appear");
        await measured(s, client, "close", rep, () => s.closeWindow(added.id), 1500);
      }
    });
  });
}

test("power: firefox", { timeout: 120000 + REPEAT * 30000 }, async (t) => {
  await withSession(t, { flags: [`size=${SIZE}`], requires: [measure] }, async (s) => {
    await setUp(s, async () => {
      await s.app("firefox");
      await s.waitForWindows(1, "", { timeoutMs: 60000 });
      await sleep(3000);
      await s.app("firefox");
      await s.waitForWindows(2, "", { timeoutMs: 60000 });
      await sleep(3000);
    });
    await actions(s, "firefox");
  });
});
