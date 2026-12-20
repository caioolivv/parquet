// SPDX-License-Identifier: GPL-3.0-or-later

// PR-51: a window opened ~100ms after another was sometimes left partly
// translucent for good (or invisible): a relayout sampled the shell's fade-in
// and our transition restored the sample after the shell's own 255.
//
// A window left translucent stays so until it closes, so the probe records
// each window's actor opacity as its round closes, at the end of its life.
// Before the last round is closed, the scenario waits until the shell has
// finished mapping and no actor has an opacity transition running (the
// shell's fade, or ours), so a window still fading is not mistaken for a
// stuck one.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";

// Installs the probe. When the first window of a round starts to close, it
// records every window of that round (titles "test-window r<N> ..."), at
// once: the client closes a round's windows in one go, and each close
// relayouts the others, starting a transition that holds them at 0 behind a
// snapshot. Sampling at the round's first close is before any of that.
// Windows not from spawn-windows.js are keyed by their own title.
async function recordOpacityAtClose(s: Session): Promise<void> {
  await s.eval(`
    global._scnOpacity = [];
    const seen = new Set();
    const roundOf = (t) => (/^test-window r\\d+ /.exec(t ?? "") ?? [t])[0];
    global.display.connect("window-created", (d, w) => {
      w.connect("unmanaging", () => {
        const round = roundOf(w.get_title());
        for (const a of global.get_window_actors()) {
          const title = a.meta_window.get_title();
          if (roundOf(title) !== round || seen.has(title)) continue;
          seen.add(title);
          global._scnOpacity.push([title, a.opacity]);
        }
      });
    });
    0`);
}

// The shell has finished mapping every window (its map effect, which owns
// the fade-in, is done) and no opacity transition is running. A window left
// at a wrong opacity after that is stuck, not fading.
async function noFadeRunning(s: Session): Promise<void> {
  await s.waitFor(
    () => s.eval<number>(`Main.wm._mapping.size +
      global.get_window_actors().filter(a => a.get_transition("opacity")).length`),
    (n) => n === 0,
    { what: "the shell's map effects and every opacity transition to end" },
  );
}

async function closedOpacities(s: Session, count: number): Promise<Array<[string, number]>> {
  return s.waitFor(
    () => s.eval<Array<[string, number]>>("global._scnOpacity"),
    (r) => r.length >= count,
    { what: `${count} windows to close` },
  );
}

test("spawn opacity: rapid spawns leave every window opaque", async (t) => {
  await withSession(t, {}, async (s) => {
    await recordOpacityAtClose(s);
    // Two windows 100ms apart, 12 rounds, each round open for 600ms. On the
    // fix's parent, 4 rounds in 10 left a window translucent.
    const rounds = 12;
    const client = s.spawn("2", "100", String(rounds), "600");
    await s.waitForWindows(2, `test-window r${rounds} `, { timeoutMs: 60000 });
    await noFadeRunning(s);
    await client.close();
    const seen = await closedOpacities(s, 2 * rounds);
    const bad = seen.filter(([, op]) => op !== 255);
    assert.deepEqual(bad, [], `windows left translucent, of ${seen.length}`);
  });
});

test("spawn opacity: windows mapped while the overview closes end opaque", async (t) => {
  await withSession(t, {}, async (s) => {
    await recordOpacityAtClose(s);
    await s.eval("Main.overview.show(); 0");
    await s.waitFor(
      () => s.eval<boolean>("Main.overview.visible && !Main.overview.animationInProgress"),
      (v) => v,
      { what: "the overview to open" },
    );
    // Close the overview the moment the first window is created, so both
    // windows map while it is closing (the shell holds their fade until then).
    await s.eval(`
      const id = global.display.connect("window-created", () => {
        global.display.disconnect(id);
        Main.overview.hide();
      });
      0`);
    const client = s.spawn("2", "100", "1");
    await s.waitForWindows(2);
    await s.waitFor(
      () => s.eval<boolean>("!Main.overview.visible"),
      (v) => v,
      { what: "the overview to close" },
    );
    await noFadeRunning(s);
    await client.close();
    const seen = await closedOpacities(s, 2);
    assert.deepEqual(seen.filter(([, op]) => op !== 255), [], "windows left translucent");
  });
});
