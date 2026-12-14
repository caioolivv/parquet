// SPDX-License-Identifier: GPL-3.0-or-later

// A seeded random keyboard session: focus, swap, move, resize, flip, float,
// close and open windows on two monitors, checking every invariant after each
// step (lib/invariants.ts). Not tied to one bug: it looks for new ones.
//
// Reproducible: a failure prints its seed and the steps so far, and
//   FUZZ_SEEDS=<seed> FUZZ_STEPS=<n> SCENARIO=random npm run test:scenarios
// replays it. The defaults (three seeds, 30 steps each) keep the suite short;
// raise them for a longer hunt.
//
// Focus mode (PR-57b): before some steps, an extra action toggles it or
// clicks a thumbnail. Those come from a second generator seeded from the same
// seed, so the main sequence is the same with them or without, and
// FUZZ_FOCUS=0 turns them off (to replay a failure from before they existed,
// or to tell whether one is focus mode's).
//
// Stacks (PR-39): likewise, a third generator adds stacking a window onto
// its neighbour, cycling a stack and clicking a stack's tab before some
// steps. FUZZ_STACK=0 turns them off.

import assert from "node:assert/strict";
import { test } from "node:test";

import { centre, toggle } from "./lib/focus.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, withSession } from "./lib/session.js";

// mulberry32: small, seedable, good enough to pick actions.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DIRS = ["h", "j", "k", "l"];
const MIN_WINDOWS = 2;
const MAX_WINDOWS = 5;

type Action = { name: string; run: (s: Session) => Promise<void> };

async function windowCount(s: Session): Promise<number> {
  return (await s.windows()).filter((w) => w.title.startsWith("test-window")).length;
}

function pickAction(r: () => number, count: number): Action {
  const dir = DIRS[Math.floor(r() * DIRS.length)];
  const roll = r();
  const chord = (name: string, ...keys: string[]): Action => ({ name, run: (s) => s.keys(...keys) });
  if (roll < 0.2) return chord(`focus ${dir}`, "Super_L", dir);
  if (roll < 0.35) return chord(`swap ${dir}`, "Super_L", "Shift_L", dir);
  if (roll < 0.5) return chord(`move ${dir}`, "Super_L", "Alt_L", dir);
  if (roll < 0.65) return chord(`resize ${dir}`, "Super_L", "Control_L", dir);
  if (roll < 0.72) return chord("flip", "Super_L", "e");
  if (roll < 0.8) return chord("float toggle", "Super_L", "BackSpace");
  if (roll < 0.9 && count > MIN_WINDOWS) {
    return {
      name: "close focused",
      run: async (s): Promise<void> => {
        const id = await s.focusedId();
        if (id !== null) await s.closeWindow(id);
      },
    };
  }
  if (count < MAX_WINDOWS) {
    return {
      name: "open a window",
      run: async (s): Promise<void> => {
        s.spawn("1", "0", "1");
        await s.waitFor(() => windowCount(s), (n) => n === count + 1, { what: "the new window" });
      },
    };
  }
  return chord("flip", "Super_L", "e");
}

// An extra focus-mode action before about one step in five, or null. The
// history gets what it did: a click with no thumbnail shown is recorded as
// skipped.
function pickFocusAction(r: () => number, history: string[], label: string): Action | null {
  const roll = r();
  if (roll < 0.1) return { name: "focus mode toggle", run: toggle };
  if (roll < 0.2) {
    return {
      name: "click a thumbnail",
      run: async (s): Promise<void> => {
        const thumbs = (await s.thumbnails()).filter((t) => t.visible);
        if (thumbs.length === 0) {
          history[history.length - 1] = `${label}. click a thumbnail (none shown, skipped)`;
          return;
        }
        const thumb = thumbs[Math.floor(r() * thumbs.length)];
        await s.click(...centre(thumb.rect));
      },
    };
  }
  return null;
}

// An extra stack action before about one step in five, or null; recorded
// as pickFocusAction's are.
function pickStackAction(r: () => number, history: string[], label: string): Action | null {
  const roll = r();
  const dir = DIRS[Math.floor(r() * DIRS.length)];
  const chord = (name: string, ...keys: string[]): Action => ({ name, run: (s) => s.keys(...keys) });
  if (roll < 0.08) return chord(`stack ${dir}`, "Super_L", "Shift_L", "Alt_L", dir);
  if (roll < 0.12) return chord("stack next", "Super_L", "bracketright");
  if (roll < 0.15) return chord("stack previous", "Super_L", "bracketleft");
  if (roll < 0.2) {
    return {
      name: "click a stack tab",
      run: async (s): Promise<void> => {
        const tabs = (await s.stackThumbnails()).filter((t) => t.visible);
        if (tabs.length === 0) {
          history[history.length - 1] = `${label}. click a stack tab (none shown, skipped)`;
          return;
        }
        const tab = tabs[Math.floor(r() * tabs.length)];
        await s.click(...centre(tab.rect));
      },
    };
  }
  return null;
}

const seeds = (process.env.FUZZ_SEEDS ?? "1,2,3").split(",").map((x) => Number(x.trim()));
const steps = Number(process.env.FUZZ_STEPS ?? "30");
const withFocusMode = process.env.FUZZ_FOCUS !== "0";
const withStacks = process.env.FUZZ_STACK !== "0";

for (const seed of seeds) {
  // About 0.6s a step: past node's default (--test-timeout in package.json)
  // for a long FUZZ_STEPS hunt.
  test(`random session: seed ${seed}, ${steps} steps on two monitors`, { timeout: 60000 + steps * 2000 }, async (t) => {
    await withSession(t, { monitors: 2 }, async (s) => {
      await s.clearMinimizeBinding();
      const r = rng(seed);
      const rf = rng(seed ^ 0x5bd1e995);
      const rs = rng(seed ^ 0x27d4eb2f);
      s.spawn("3", "100", "1");
      await s.waitForWindows(3);
      const history: string[] = [];
      const first = await checkInvariants(s);
      assert.deepEqual(first, [], "invariants before any step");
      for (let i = 1; i <= steps; i++) {
        const extra = withFocusMode ? pickFocusAction(rf, history, `${i}a`) : null;
        if (extra) {
          history.push(`${i}a. ${extra.name}`);
          await extra.run(s);
          const bad = await checkInvariants(s);
          assert.deepEqual(bad, [], `seed ${seed}, after step ${i}a:\n${history.join("\n")}\n`);
        }
        const stacking = withStacks ? pickStackAction(rs, history, `${i}b`) : null;
        if (stacking) {
          history.push(`${i}b. ${stacking.name}`);
          await stacking.run(s);
          const bad = await checkInvariants(s);
          assert.deepEqual(bad, [], `seed ${seed}, after step ${i}b:\n${history.join("\n")}\n`);
        }
        const action = pickAction(r, await windowCount(s));
        history.push(`${i}. ${action.name}`);
        await action.run(s);
        const bad = await checkInvariants(s);
        assert.deepEqual(bad, [], `seed ${seed}, after step ${i}:\n${history.join("\n")}\n`);
      }
    });
  });
}
