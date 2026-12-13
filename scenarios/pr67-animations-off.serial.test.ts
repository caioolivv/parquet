// SPDX-License-Identifier: GPL-3.0-or-later

// PR-67: animations off means no snapshot and no waiting, whichever switch
// turns them off. With GNOME's enable-animations off, only the shell's own
// `ease` shortened itself: a resize still painted a snapshot, hid the window
// behind it until the client committed, then "animated" for no time.
//
// Only GNOME's "takes no snapshot" case fails on the fix's parent. Our own
// switch was already right, and the un-maximize cases pass on both: they are
// here so that skipping the animation never skips the wait for the client.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Work } from "../src/Stats.js";
import { checkInvariants } from "./lib/invariants.js";
import { type Session, type WindowState, withSession } from "./lib/session.js";
import { parseTrace } from "./lib/trace.js";

type Switch = (s: Session, on: boolean) => Promise<void>;

const SWITCHES: Array<[string, Switch]> = [
  ["GNOME's enable-animations", async (s, on): Promise<void> => {
    await s.eval(`new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.interface"})
      .set_boolean("enable-animations", ${on}); 0`);
    await s.waitFor(
      () => s.eval<boolean>("imports.gi.St.Settings.get().enable_animations"),
      (v) => v === on,
      { what: `the shell's animations ${on ? "on" : "off"}` },
    );
  }],
  ["our animations-enabled", (s, on): Promise<void> => s.setSetting("animations-enabled", "b", on)],
];

const work = async (s: Session): Promise<Work | null> => (await s.cost()).report?.work ?? null;

const geometry = (ws: WindowState[]): string =>
  ws.map((w) => `${w.id}:${w.frame.width}x${w.frame.height}+${w.frame.x}+${w.frame.y}`).sort().join(" ");

// Presses a chord and waits for some window to move, then for rest.
async function chord(s: Session, ...names: string[]): Promise<void> {
  const before = geometry(await s.settled());
  await s.keys(...names);
  await s.waitFor(() => s.windows(), (ws) => geometry(ws) !== before, { what: `${names.join("+")} to move a window` });
  await s.settled();
}

for (const [name, set] of SWITCHES) {
  test(`PR-67: ${name} off takes no snapshot`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("2", "100", "1", "--slow-commit", "60");
      await s.waitForWindows(2);
      const [left] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
      await s.focus(left.title);
      await set(s, false);

      const before = await work(s);
      await s.traceStart();
      await chord(s, "Super_L", "Control_L", "l");
      await chord(s, "Super_L", "Shift_L", "l");
      // Focus mode in and out: no flights, ghosts or frozen thumbnails.
      await chord(s, "Shift_L", "Super_L", "f");
      await chord(s, "Shift_L", "Super_L", "f");
      const entries = parseTrace(await s.traceStop());
      // What is seen: no stand-in, and no window hidden while it waits.
      assert.deepEqual(entries.filter((e) => e.layer === "clone").map((e) => e.title), [], "snapshots drawn");
      assert.deepEqual(
        entries.filter((e) => e.layer === "actor" && e.opacity < 255).map((e) => `${e.title} ${e.opacity}`),
        [], "windows hidden",
      );
      assert.deepEqual(await checkInvariants(s), []);
      const after = await work(s);
      if (before && after) {
        for (const key of ["snapshots", "transitions", "cascades"] as const) {
          assert.equal(after[key] - before[key], 0, key);
        }
      }

      // A new window is still held until its client draws it at its tile
      // (PR-54), then shown: that is no animation.
      s.spawn("1", "0", "1", "--size", "300x200", "--slow-commit", "60");
      await s.waitForWindows(3);
      await s.settled();
      assert.deepEqual(await checkInvariants(s), []);
      const held = await work(s);
      if (after && held) assert.equal(held.spawnHolds - after.spawnHolds, 1, "the new window was held");
      assert.deepEqual(
        await s.eval<number[]>("global.get_window_actors().map(a => a.get_first_child().opacity)"),
        [255, 255, 255], "no window left hidden",
      );

      // Back on, at once: the next resize crossfades again.
      await set(s, true);
      const off = await work(s);
      await s.focus(left.title);
      await chord(s, "Super_L", "Control_L", "l");
      const on = await work(s);
      if (off && on) assert.ok(on.transitions > off.transitions, "a transition once animations are back on");
    });
  });

  // The un-maximize paths, which mix animation with the wait for the client
  // that must stay (PR-33): the maximize policy's own, and the one asked for
  // elsewhere, where the shell has already prepared its stretch (PR-65).
  test(`PR-67: ${name} off still lands an un-maximized window on its tile`, async (t) => {
    await withSession(t, {}, async (s) => {
      s.spawn("2", "100", "1", "--slow-commit", "60");
      await s.waitForWindows(2);
      const [left, right] = (await s.settled()).sort((a, b) => a.frame.x - b.frame.x);
      await set(s, false);
      const byId = async (id: number): Promise<WindowState> => (await s.windows()).find((w) => w.id === id)!;
      const maximize = async (w: WindowState): Promise<void> => {
        await s.focus(w.title);
        await s.eval("global.display.focus_window.maximize(); 0");
        await s.waitFor(() => byId(w.id), (x) => x.maximized, { what: `${w.title} maximized` });
        await s.settled();
      };
      const before = await work(s);

      await maximize(left);
      await s.eval("global.display.focus_window.unmaximize(); 0");
      await s.waitFor(() => byId(left.id), (x) => !x.maximized, { what: "un-maximized by its owner" });
      assert.deepEqual(await checkInvariants(s), []);

      await maximize(left);
      await s.focus(right.title);
      await s.waitFor(() => byId(left.id), (x) => !x.maximized, { what: "un-maximized by the policy" });
      assert.deepEqual(await checkInvariants(s), []);

      const after = await work(s);
      if (before && after) assert.equal(after.snapshots - before.snapshots, 0, "snapshots");
    });
  });
}
