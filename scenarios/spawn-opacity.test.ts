// SPDX-License-Identifier: GPL-3.0-or-later

// A window opened ~100ms after another must not be left partly translucent: a
// relayout that samples the shell's fade-in would have our transition restore
// the sample after the shell's own 255. The probe records each window's actor
// opacity as its round closes, after waiting for the shell's map effect and
// ours to finish, so a window still fading is not mistaken for a stuck one.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type Session, withSession } from "./lib/session.js";

// Installs the probe. At a round's first close it records every window of the
// round at once, before each close's relayout starts a transition that holds
// the others at 0 behind a snapshot. Windows not from spawn-windows.js are
// keyed by their own title.
async function recordOpacityAtClose(s: Session): Promise<void> {
  await s.eval(`
    global._scnOpacity = [];
    global._scnOverlaps = [];
    global._scnOverviewSpawns = 0;
    const seen = new Set();
    const roundOf = (t) => (/^test-window r\\d+ /.exec(t ?? "") ?? [t])[0];
    global.display.connect("window-created", (d, w) => {
      if (Main.overview.animationInProgress) global._scnOverviewSpawns++;
      const actor = w.get_compositor_private();
      const ff = actor.connect("first-frame", () => {
        actor.disconnect(ff);
        if (global.get_window_actors().some(a => a !== actor &&
            roundOf(a.meta_window.get_title()) === roundOf(w.get_title()) &&
            Main.wm._mapping.has(a))) global._scnOverlaps.push(roundOf(w.get_title()));
      });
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
    () =>
      s.eval<number>(`Main.wm._mapping.size +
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
    // Two windows 100ms apart, 12 rounds, each round open for 600ms. Without
    // the fix, 4 rounds in 10 left a window translucent.
    const rounds = 12;
    const client = s.spawn("2", "100", String(rounds), "600");
    await s.waitForWindows(2, `test-window r${rounds} `, { timeoutMs: 60000 });
    await noFadeRunning(s);
    await client.close();
    const seen = await closedOpacities(s, 2 * rounds);
    const bad = seen.filter(([, op]) => op !== 255);
    assert.deepEqual(bad, [], `windows left translucent, of ${seen.length}`);
    assert.equal(
      new Set(await s.eval<string[]>("global._scnOverlaps")).size,
      rounds,
      "each round mapped a second window during the first window's fade",
    );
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
    assert.deepEqual(
      seen.filter(([, op]) => op !== 255),
      [],
      "windows left translucent",
    );
    assert.ok(
      (await s.eval<number>("global._scnOverviewSpawns")) > 0,
      "a window was created during the overview close",
    );
  });
});
